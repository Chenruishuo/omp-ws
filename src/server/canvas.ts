// `canvas_show` host tool: per-session canvas store, capability-URL serving,
// file watching for `path` mode. See docs/ARCHITECTURE.md "Canvas (host tool)".
import { watch, type FSWatcher } from "node:fs";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isRecord, type JsonRecord } from "../shared/messages.ts";
import type { CanvasInfo } from "../shared/protocol.ts";
import type { HostToolDefinition } from "./rpc-client.ts";

export const CANVAS_TOOL: HostToolDefinition = {
	name: "canvas_show",
	label: "Canvas",
	description:
		"Show an HTML document in the canvas pane next to the chat in the user's omp-ws browser workspace. Pass `html` (a complete, self-contained document: inline CSS/JS, CDN scripts allowed) or `path` (an .html file; the canvas then live-reloads whenever the file changes and resolves relative asset URLs against its directory). Use it for dashboards, charts, reports, tables, diagrams. Each call replaces the canvas.",
	parameters: {
		type: "object",
		additionalProperties: false,
		properties: {
			html: { type: "string" },
			path: { type: "string", description: "Absolute or session-cwd-relative path of an .html file" },
			title: { type: "string" },
		},
	},
	loadMode: "essential",
};

export const CANVAS_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";

/** Persisted per-session canvas state (part of state.json). */
export interface CanvasRecord {
	title?: string;
	/** Absolute source file in `path` mode; absent for inline canvases. */
	path?: string;
	version: number;
}

export interface CanvasRegistration {
	sessionId: string;
	token: string;
	/** Session cwd used to resolve relative `path` arguments. */
	getCwd: () => string;
	/** Fired on every canvas update (tool call or watched-file change). */
	onUpdate: (canvas: CanvasInfo) => void;
	/** Restored state from state.json, if any. */
	record?: CanvasRecord;
}

interface CanvasEntry {
	sessionId: string;
	token: string;
	getCwd: () => string;
	onUpdate: (canvas: CanvasInfo) => void;
	title: string | undefined;
	path: string | undefined; // absolute; undefined = inline mode
	version: number;
	updatedAt: number;
	watcher: FSWatcher | null;
	watchDebounce: Timer | undefined;
}

const WATCH_DEBOUNCE_MS = 150;

function contentTypeFor(path: string): string {
	const type = Bun.file(path).type;
	return type && type.length > 0 ? type : "application/octet-stream";
}

export class CanvasManager {
	private readonly byToken = new Map<string, CanvasEntry>();
	private readonly bySession = new Map<string, CanvasEntry>();

	constructor(private readonly stateDir: string) {}

	private inlineFile(sessionId: string): string {
		return join(this.stateDir, "canvas", `${sessionId}.html`);
	}

	/** Registers a session's canvas slot; restores persisted state when given. */
	register(reg: CanvasRegistration): SessionCanvas {
		const entry: CanvasEntry = {
			sessionId: reg.sessionId,
			token: reg.token,
			getCwd: reg.getCwd,
			onUpdate: reg.onUpdate,
			title: reg.record?.title,
			path: reg.record?.path,
			version: reg.record?.version ?? 0,
			updatedAt: Date.now(),
			watcher: null,
			watchDebounce: undefined,
		};
		this.byToken.set(reg.token, entry);
		this.bySession.set(reg.sessionId, entry);
		if (entry.path && entry.version > 0) this.startWatch(entry);
		return new SessionCanvas(this, entry);
	}

	unregister(sessionId: string): void {
		const entry = this.bySession.get(sessionId);
		if (!entry) return;
		this.stopWatch(entry);
		this.bySession.delete(sessionId);
		this.byToken.delete(entry.token);
	}

	info(entry: CanvasEntry): CanvasInfo | null {
		if (entry.version === 0) return null;
		const info: CanvasInfo = {
			version: entry.version,
			url: `/canvas/${entry.token}/`,
			updatedAt: entry.updatedAt,
		};
		if (entry.title !== undefined) info.title = entry.title;
		if (entry.path !== undefined) info.path = entry.path;
		return info;
	}

	record(entry: CanvasEntry): CanvasRecord | undefined {
		if (entry.version === 0) return undefined;
		const record: CanvasRecord = { version: entry.version };
		if (entry.title !== undefined) record.title = entry.title;
		if (entry.path !== undefined) record.path = entry.path;
		return record;
	}

	/** Handles one `canvas_show` call. Throws on invalid arguments. */
	async show(entry: CanvasEntry, args: JsonRecord): Promise<string> {
		const html = typeof args.html === "string" ? args.html : undefined;
		const rawPath = typeof args.path === "string" && args.path.length > 0 ? args.path : undefined;
		const title = typeof args.title === "string" && args.title.length > 0 ? args.title : undefined;
		if ((html === undefined) === (rawPath === undefined)) {
			throw new Error("canvas_show takes exactly one of `html` or `path`");
		}
		if (html !== undefined) {
			await mkdir(join(this.stateDir, "canvas"), { recursive: true, mode: 0o700 });
			await writeFile(this.inlineFile(entry.sessionId), html, { mode: 0o600 });
			this.stopWatch(entry);
			entry.path = undefined;
			entry.title = title;
		} else if (rawPath !== undefined) {
			const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(entry.getCwd(), rawPath);
			const st = await stat(abs).catch(() => null);
			if (!st || !st.isFile()) throw new Error(`canvas_show: file not found: ${abs}`);
			this.stopWatch(entry);
			entry.path = abs;
			entry.title = title ?? basename(abs);
			this.startWatch(entry);
		}
		entry.version += 1;
		entry.updatedAt = Date.now();
		const info = this.info(entry);
		if (info) entry.onUpdate(info);
		return `Canvas updated (v${entry.version}): ${entry.title ?? "Canvas"}. The user sees it in the canvas pane.`;
	}

	private startWatch(entry: CanvasEntry): void {
		if (!entry.path) return;
		try {
			const name = basename(entry.path);
			entry.watcher = watch(dirname(entry.path), (_event, file) => {
				if (file !== null && file !== name) return;
				clearTimeout(entry.watchDebounce);
				entry.watchDebounce = setTimeout(() => {
					entry.version += 1;
					entry.updatedAt = Date.now();
					const info = this.info(entry);
					if (info) entry.onUpdate(info);
				}, WATCH_DEBOUNCE_MS);
			});
		} catch {
			entry.watcher = null; // file vanished; next canvas_show re-arms
		}
	}

	private stopWatch(entry: CanvasEntry): void {
		clearTimeout(entry.watchDebounce);
		entry.watchDebounce = undefined;
		entry.watcher?.close();
		entry.watcher = null;
	}

	/** Serves `/canvas/<token>/[asset]`. `subpath` is already URL-decoded, no leading slash. */
	async serve(token: string, subpath: string): Promise<Response> {
		const entry = this.byToken.get(token);
		if (!entry || entry.version === 0) return new Response("Not found", { status: 404 });
		const headers: Record<string, string> = {
			"Content-Security-Policy": CANVAS_CSP,
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
		};
		const document = subpath === "" || subpath === "/";
		let target: string;
		if (!entry.path) {
			if (!document) return new Response("Not found", { status: 404 });
			target = this.inlineFile(entry.sessionId);
		} else {
			const dir = dirname(entry.path);
			const asset = document ? basename(entry.path) : subpath;
			const within = (base: string, path: string): boolean => {
				const diff = relative(base, path);
				return diff !== ".." && !diff.startsWith(`..${sep}`) && !isAbsolute(diff);
			};
			const resolved = resolve(dir, asset);
			if (!within(dir, resolved)) return new Response("Forbidden", { status: 403 });
			const [base, file] = await Promise.all([realpath(dir).catch(() => null), realpath(resolved).catch(() => null)]);
			if (!base || !file) return new Response("Not found", { status: 404 });
			if (!within(base, file)) return new Response("Forbidden", { status: 403 });
			target = file;
		}
		const file = Bun.file(target);
		if (!(await file.exists())) return new Response("Not found", { status: 404 });
		headers["Content-Type"] = document ? "text/html; charset=utf-8" : contentTypeFor(target);
		return new Response(file, { headers });
	}

	dispose(): void {
		for (const entry of this.byToken.values()) this.stopWatch(entry);
		this.byToken.clear();
		this.bySession.clear();
	}
}

/** Per-session facade handed to WorkspaceSession. */
export class SessionCanvas {
	constructor(
		private readonly manager: CanvasManager,
		private readonly entry: CanvasEntry,
	) {}

	info(): CanvasInfo | null {
		return this.manager.info(this.entry);
	}

	record(): CanvasRecord | undefined {
		return this.manager.record(this.entry);
	}

	/** Host tool handler body: returns the tool result text, throws on bad args. */
	async show(args: unknown): Promise<string> {
		return await this.manager.show(this.entry, isRecord(args) ? args : {});
	}

	dispose(): void {
		this.manager.unregister(this.entry.sessionId);
	}
}
