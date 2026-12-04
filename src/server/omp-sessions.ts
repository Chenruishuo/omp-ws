// Browse omp's own session store (~/.omp/agent/sessions) so past terminal
// conversations can be resumed inside the workspace.
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../shared/messages.ts";
import type { OmpSessionInfo } from "../shared/protocol.ts";

const SESSION_FILE = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
/** Newest files parsed per listing; keeps one listing to a few dozen file reads. */
const SCAN_CAP = 120;

export interface OmpSessionStoreOptions {
	/** Session store root; default `~/.omp/agent/sessions`. */
	root?: string;
	/** Probes which ids a running omp holds; default shells out to `<omp> session lease`. */
	probeLeases?: (ids: string[]) => Promise<Set<string>>;
	ompPath?: string;
}

async function readHeader(file: string): Promise<{ cwd?: string; title?: string; parent?: boolean } | null> {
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
			parent: typeof record.parentSession === "string",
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

/** Newest omp sessions across every project directory, newest first. */
export async function listOmpSessions(limit: number, options: OmpSessionStoreOptions = {}): Promise<OmpSessionInfo[]> {
	const root = options.root ?? join(homedir(), ".omp", "agent", "sessions");
	const projects = await readdir(root, { withFileTypes: true }).catch(() => []);
	const files: { file: string; id: string; mtimeMs: number }[] = [];
	for (const project of projects) {
		if (!project.isDirectory()) continue;
		const dir = join(root, project.name);
		const names = await readdir(dir).catch(() => []);
		for (const name of names) {
			const match = SESSION_FILE.exec(name);
			if (!match) continue;
			const file = join(dir, name);
			const st = await stat(file).catch(() => null);
			if (st) files.push({ file, id: match[1]!, mtimeMs: st.mtimeMs });
		}
	}
	files.sort((a, b) => b.mtimeMs - a.mtimeMs);

	const picked: OmpSessionInfo[] = [];
	for (const candidate of files.slice(0, SCAN_CAP)) {
		const header = await readHeader(candidate.file);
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
