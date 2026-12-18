// Browse omp's own session store (~/.omp/agent/sessions) so past terminal
// conversations can be resumed inside the workspace.
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceError } from "./hub-types.ts";
import { isRecord } from "../shared/messages.ts";
import type { OmpSessionInfo } from "../shared/protocol.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEADER_BATCH = 16; // Bound concurrent header streams, including on network filesystems.
const LEASE_BATCH = 1024; // 1024 UUID arguments fit in ~46 KiB including pointers on 64-bit hosts.
type Header = Pick<OmpSessionInfo, "id" | "cwd" | "title">;
type Candidate = Header & { mtimeMs: number };
type Leases = { held: string[]; unknown: string[] };

async function readHeader(file: string): Promise<Header | null> {
	const stream = createReadStream(file, { encoding: "utf8", highWaterMark: 4096 });
	const lines = createInterface({ input: stream, crlfDelay: Infinity });
	let title = "";
	try {
		for await (const line of lines) {
			if (!line.trim()) continue;
			const record: unknown = JSON.parse(line);
			if (!isRecord(record)) return null;
			if (record.type === "title") { title = typeof record.title === "string" ? record.title : ""; continue; }
			if (record.type !== "session" || typeof record.id !== "string" || !UUID.test(record.id) || typeof record.cwd !== "string" || !record.cwd) return null;
			return { id: record.id, cwd: record.cwd, title: title || (typeof record.title === "string" ? record.title : "") };
		}
		return null;
	} finally {
		lines.close();
		stream.destroy();
	}
}

async function probeLeases(ompPath: string, ids: string[], env?: Record<string, string>): Promise<Leases> {
	const proc = Bun.spawn([ompPath, "session", "lease", "--json", "--", ...ids], { env: { ...process.env, ...env, OMP_WS_PASSWORD: undefined }, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10_000 });
	const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	if (code !== 0) throw new Error("Session lease probe failed");
	const parsed: unknown = JSON.parse(text);
	if (!isRecord(parsed) || !Array.isArray(parsed.held) || !Array.isArray(parsed.unknown)) throw new Error("Invalid session lease response");
	return { held: parsed.held, unknown: parsed.unknown };
}

// Native pack skips symlinks and special files, then unpack replaces the old artifact tree.
async function checkArtifacts(path: string): Promise<void> {
	const info = await lstat(path).catch((err: NodeJS.ErrnoException) => {
		if (err.code === "ENOENT") return null;
		throw err;
	});
	if (!info) return;
	if (!info.isDirectory()) throw new WorkspaceError(`Cannot safely transfer session artifacts at ${path}`, "move_failed");
	for (const entry of await readdir(path, { withFileTypes: true })) {
		if (entry.isDirectory()) await checkArtifacts(join(path, entry.name));
		else if (!entry.isFile()) throw new WorkspaceError(`Session artifact ${entry.name} is a link or special file. Nothing was moved.`, "move_failed");
	}
}

/** The two dialog endpoints share the scan, not the volatile lease state. */
export class OmpSessionStore {
	private readonly cache = new Map<string, { ctimeMs: number; mtimeMs: number; size: number; header: Header }>();
	private pending: Promise<Candidate[]> | undefined;

	private readonly root: string;

	constructor(root?: string, private readonly ompPath = "omp", private readonly env?: Record<string, string>) {
		this.root = root ?? join(env?.PI_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".omp", "agent"), "sessions");
	}

	/** --session-id adopts the saved cwd even with --cwd. Use omp's single-session
	 * transfer so the header, artifacts and project index move together. */
	async move(id: string, cwd: string, target: string, sessionFile: string | undefined, unwritten: boolean): Promise<boolean> {
		if (!UUID.test(id)) throw new WorkspaceError("Invalid native session id", "stale_session");
		const projects = await readdir(this.root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
			if (err.code === "ENOENT") return [];
			throw err;
		});
		let source: string | undefined;
		for (const project of projects) {
			if (!project.isDirectory()) continue;
			const dir = join(this.root, project.name);
			for (const name of await readdir(dir)) {
				if (!name.endsWith(`_${id}.jsonl`)) continue;
				if (source) throw new WorkspaceError("Multiple saved copies of this session; cannot move it unambiguously.", "conflict");
				source = join(dir, name);
			}
		}
		const leases = await probeLeases(this.ompPath, [id], this.env);
		if (leases.held.length || leases.unknown.length) throw new WorkspaceError("Cannot move a session owned by another process or with unknown ownership.", "session_busy");
		if (!source) {
			// omp allocates a filename before it writes the first conversation.
			if (!unwritten || (sessionFile && await Bun.file(sessionFile).exists())) throw new WorkspaceError("Cannot locate the saved conversation. Nothing was moved.", "move_failed");
			return false;
		}
		const header = await readHeader(source);
		if (header?.id !== id || (sessionFile && source !== sessionFile) ||
			(header.cwd !== cwd && await realpath(header.cwd).catch(() => header.cwd) !== await realpath(cwd).catch(() => cwd))) {
			throw new WorkspaceError("The saved conversation or project changed. Reopen it before moving.", "stale_session");
		}
		await checkArtifacts(source.slice(0, -".jsonl".length));
		const work = await mkdtemp(join(tmpdir(), "omp-ws-move-"));
		const archive = join(work, "session.tar");
		let retain = false;
		try {
			const before = await stat(source, { bigint: true });
			await this.transfer("pack", source, archive);
			const after = await stat(source, { bigint: true });
			if (before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) throw new WorkspaceError("The session changed while packing. Try again.", "session_busy");
			retain = true;
			const dest = await this.transfer("unpack", archive, "--cwd", target);
			const moved = await readHeader(dest);
			if (moved?.id !== id || moved.cwd !== target) throw new Error("Unexpected session identity or directory after unpack");
			retain = false;
			return true;
		} catch (err) {
			if (!retain) throw err;
			throw new WorkspaceError(`Could not confirm the move. Recovery archive: ${archive}. ${err instanceof Error ? err.message : String(err)}`, "move_failed");
		} finally {
			if (!retain) await rm(work, { recursive: true, force: true }).catch(() => {});
		}
	}

	private async transfer(action: "pack" | "unpack", ...args: string[]): Promise<string> {
		const proc = Bun.spawn([this.ompPath, "session", action, ...args], {
			env: { ...process.env, ...this.env, OMP_WS_PASSWORD: undefined }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		if (code !== 0) throw new WorkspaceError(`omp session ${action} failed: ${err.trim().slice(-500) || `exit ${code}`}`, "move_failed");
		if (action === "pack" && /(?:missing|not found)/i.test(err)) throw new WorkspaceError(`Incomplete session archive: ${err.trim().slice(-500)}`, "move_failed");
		return out.trim();
	}

	sessions(): Promise<Candidate[]> {
		return this.pending ??= this.scan().finally(() => { this.pending = undefined; });
	}

	private async candidate(dir: string, name: string, seen: Set<string>): Promise<Candidate | null> {
		const file = join(dir, name);
		const st = await stat(file).catch(() => null);
		if (!st?.isFile()) return null;
		const cached = this.cache.get(file);
		const current = cached && st.ctimeMs === cached.ctimeMs && st.mtimeMs === cached.mtimeMs && st.size === cached.size;
		const header = current ? cached.header : await readHeader(file).catch(() => null);
		// A renamed standalone copy cannot be resumed by this ID, even if the header is valid.
		if (!header || !name.endsWith(`_${header.id}.jsonl`)) return null;
		seen.add(file);
		if (!current) this.cache.set(file, { ctimeMs: st.ctimeMs, mtimeMs: st.mtimeMs, size: st.size, header });
		return { ...header, mtimeMs: st.mtimeMs };
	}

	private async scan(): Promise<Candidate[]> {
		const projects = await readdir(this.root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
			if (err.code === "ENOENT") return [];
			throw err;
		});
		const seen = new Set<string>();
		const newest = new Map<string, Candidate>();
		const projectDirs = projects.filter(p => p.isDirectory()).map(p => join(this.root, p.name));
		const PROJECT_BATCH = 8;
		for (let p = 0; p < projectDirs.length; p += PROJECT_BATCH) {
			const batchDirs = projectDirs.slice(p, p + PROJECT_BATCH);
			const headersPerDir = Math.floor(HEADER_BATCH / batchDirs.length);
			const batchRows = await Promise.all(
				batchDirs.map(async dir => {
					const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
					const rows: Candidate[] = [];
					for (let i = 0; i < entries.length; i += headersPerDir) {
						const pending: Promise<Candidate | null>[] = [];
						for (let j = i, end = Math.min(i + headersPerDir, entries.length); j < end; j++) {
							const entry = entries[j]!;
							if (entry.name.endsWith(".jsonl") && (entry.isFile() || entry.isSymbolicLink())) pending.push(this.candidate(dir, entry.name, seen));
						}
						for (const row of await Promise.all(pending)) if (row) rows.push(row);
					}
					return rows;
				}),
			);
			for (const rows of batchRows) {
				for (const row of rows) {
					const prior = newest.get(row.id);
					if (!prior || prior.mtimeMs < row.mtimeMs) newest.set(row.id, row);
				}
			}
		}
		for (const file of this.cache.keys()) if (!seen.has(file)) this.cache.delete(file);
		return [...newest.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
	}

	async list(probe = (ids: string[]) => probeLeases(this.ompPath, ids, this.env)): Promise<OmpSessionInfo[]> {
		const sessions = await this.sessions();
		const result: OmpSessionInfo[] = [];
		// Keep exec argv well below platform limits even for a long-lived store.
		for (let i = 0; i < sessions.length; i += LEASE_BATCH) {
			const batch = sessions.slice(i, i + LEASE_BATCH);
			const ids = batch.map(s => s.id);
			const leases = await probe(ids).catch(() => ({ held: [], unknown: ids }));
			const held = new Set(leases.held), unknown = new Set(leases.unknown);
			for (const s of batch) result.push({ ...s, held: unknown.has(s.id) ? null : held.has(s.id) });
		}
		return result;
	}
}
