// Browse omp's own session store (~/.omp/agent/sessions) so past terminal
// conversations can be resumed inside the workspace.
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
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

async function probeLeases(ompPath: string, ids: string[]): Promise<Leases> {
	const proc = Bun.spawn([ompPath, "session", "lease", "--json", "--", ...ids], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10_000 });
	const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	if (code !== 0) throw new Error("Session lease probe failed");
	const parsed: unknown = JSON.parse(text);
	if (!isRecord(parsed) || !Array.isArray(parsed.held) || !Array.isArray(parsed.unknown)) throw new Error("Invalid session lease response");
	return { held: parsed.held, unknown: parsed.unknown };
}

/** The two dialog endpoints share the scan, not the volatile lease state. */
export class OmpSessionStore {
	private readonly cache = new Map<string, { ctimeMs: number; mtimeMs: number; size: number; header: Header }>();
	private pending: Promise<Candidate[]> | undefined;

	constructor(private readonly root = join(homedir(), ".omp", "agent", "sessions"), private readonly ompPath = "omp") {}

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

	async list(probe = (ids: string[]) => probeLeases(this.ompPath, ids)): Promise<OmpSessionInfo[]> {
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
