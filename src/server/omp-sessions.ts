// Browse omp's own session store (~/.omp/agent/sessions) so past terminal
// conversations can be resumed inside the workspace.
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../shared/messages.ts";
import type { OmpSessionInfo } from "../shared/protocol.ts";

const SESSION_FILE = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

/** The `type:"session"` header record of a transcript file. */
interface SessionHeader {
	cwd?: string;
	title?: string;
}

export interface OmpSessionStoreOptions {
	/** Session store root; default `~/.omp/agent/sessions`. */
	root?: string;
	/** Probes which ids a running omp holds; default shells out to `<omp> session lease`. */
	probeLeases?: (ids: string[]) => Promise<Set<string>>;
	ompPath?: string;
}

async function readHeader(file: string): Promise<SessionHeader | null> {
	// The header is a `type:"session"` record within the first few lines
	// (an auto-title record may precede it).
	const handle = Bun.file(file);
	const head = await handle.slice(0, 16 * 1024).text();
	for (const line of head.split("\n").slice(0, 8)) {
		if (!line.trim()) continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue; // a cut-off final line of the window, or padding
		}
		if (!isRecord(record) || record.type !== "session") continue;
		return {
			...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}),
			...(typeof record.title === "string" && record.title ? { title: record.title } : {}),
		};
	}
	return null;
}

async function defaultProbeLeases(ompPath: string, ids: string[]): Promise<Set<string>> {
	if (ids.length === 0) return new Set();
	try {
		const proc = Bun.spawn([ompPath, "session", "lease", "--json", "--", ...ids], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
		});
		const text = await new Response(proc.stdout).text();
		await proc.exited;
		const parsed: unknown = JSON.parse(text);
		if (isRecord(parsed) && Array.isArray(parsed.held)) {
			return new Set(parsed.held.filter((id): id is string => typeof id === "string"));
		}
	} catch {
		// omp missing or incompatible: report nothing held; resume still fails safely later.
	}
	return new Set();
}

/**
 * Session headers are immutable once written; cache them keyed by file + size
 * so repeat listings skip re-reading every transcript head (slow on NFS).
 */
const headerCache = new Map<string, { size: number; header: SessionHeader | null }>();

/** Every omp session across every project directory, newest first. */
export async function listOmpSessions(limit = Infinity, options: OmpSessionStoreOptions = {}): Promise<OmpSessionInfo[]> {
	const root = options.root ?? join(homedir(), ".omp", "agent", "sessions");
	const projects = await readdir(root, { withFileTypes: true }).catch(() => []);
	const files: { file: string; id: string; mtimeMs: number; size: number }[] = [];
	for (const project of projects) {
		if (!project.isDirectory()) continue;
		const dir = join(root, project.name);
		const names = await readdir(dir).catch(() => []);
		for (const name of names) {
			const match = SESSION_FILE.exec(name);
			if (!match) continue;
			const file = join(dir, name);
			const st = await stat(file).catch(() => null);
			if (st) files.push({ file, id: match[1]!, mtimeMs: st.mtimeMs, size: st.size });
		}
	}
	files.sort((a, b) => b.mtimeMs - a.mtimeMs);

	const picked: OmpSessionInfo[] = [];
	for (const candidate of files) {
		const cached = headerCache.get(candidate.file);
		const header = cached && cached.size === candidate.size ? cached.header : await readHeader(candidate.file);
		if (!cached || cached.size !== candidate.size) headerCache.set(candidate.file, { size: candidate.size, header });
		if (!header?.cwd) continue; // unreadable or headerless (foreign file)
		picked.push({
			id: candidate.id,
			cwd: header.cwd,
			title: header.title ?? "",
			mtimeMs: candidate.mtimeMs,
			held: false,
		});
		if (picked.length >= limit) break;
	}

	const probe = options.probeLeases ?? (ids => defaultProbeLeases(options.ompPath ?? "omp", ids));
	const held = await probe(picked.map(s => s.id));
	for (const session of picked) session.held = held.has(session.id);
	return picked;
}
