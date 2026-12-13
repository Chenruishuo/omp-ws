// Offline transcript tail: reads the native omp session file read-only so a
// dormant session can be inspected without spawning omp.
//
// File layout (see ~/.omp/agent/sessions/*/*_<ompSessionId>.jsonl): one JSON object
// per line; entries carry `id` and `parentId` (a tree). Offline output follows
// the last appended branch. Entry types seen: `message` (with `.message`),
// `custom`, `custom_message`, `compaction`, `model_change`, `session`, `title`.
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../shared/messages.ts";
import type { AgentMessage, DisplayMessage } from "../shared/protocol.ts";

/** Files reach 100+ MB; the tail we need is far smaller. */
const TAIL_BYTES = 4 * 1024 * 1024;

export function defaultSessionsRoot(env: Record<string, string | undefined>): string {
	return env.OMP_SESSIONS_DIR ?? join(homedir(), ".omp", "agent", "sessions");
}

export interface OfflineTail {
	path: string;
	rows: DisplayMessage[];
	hasMore: boolean;
}

/** Search project buckets for the newest matching native JSONL file. */
export async function findSessionFile(root: string, ompSessionId: string): Promise<string | undefined> {
	const suffix = `_${ompSessionId}.jsonl`;
	let newest: string | undefined, mtime = -Infinity;
	let buckets: string[];
	try {
		buckets = await readdir(root);
	} catch {
		return undefined;
	}
	for (const bucket of buckets) {
		const dir = join(root, bucket);
		let names: string[];
		try {
			names = await readdir(dir);
		} catch {
			continue; // not a directory
		}
		for (const name of names) {
			if (!name.endsWith(suffix)) continue;
			const path = join(dir, name);
			const info = await stat(path).catch(() => null);
			if (info?.isFile() && info.mtimeMs > mtime) { newest = path; mtime = info.mtimeMs; }
		}
	}
	return newest;
}

interface NativeEntry {
	id?: unknown;
	parentId?: unknown;
	type?: unknown;
	message?: unknown;
}

/** Reads the last `bytes` of a file and splits it into whole lines (the first one may be partial). */
async function readTailLines(path: string, bytes: number): Promise<{ lines: string[]; truncated: boolean }> {
	const handle = await open(path, "r");
	try {
		const info = await handle.stat();
		const size = Number(info.size);
		const start = Math.max(0, size - bytes);
		const offset = start > 0 ? start - 1 : 0;
		const length = size - offset;
		if (length <= 0) return { lines: [], truncated: false };
		const buffer = Buffer.alloc(length);
		let read = 0;
		while (read < length) {
			const { bytesRead } = await handle.read(buffer, read, length - read, offset + read);
			if (bytesRead === 0) break;
			read += bytesRead;
		}
		const lines = buffer.toString("utf8", 0, read).split("\n");
		if (start > 0) lines.shift(); // The extra byte preserves a line starting exactly at `start`.
		return { lines, truncated: start > 0 };
	} finally {
		await handle.close();
	}
}

/**
 * Follow the last complete entry with an id, even if it is bookkeeping. This
 * is the last appended branch, not proof of an independently navigated active leaf.
 * Walking stops at an id outside the tail window.
 */
export async function readOfflineTail(path: string, limit: number): Promise<OfflineTail> {
	const { lines, truncated } = await readTailLines(path, TAIL_BYTES);
	const byId = new Map<string, NativeEntry>();
	let leafId: string | undefined;
	for (const line of lines) {
		let parsed: unknown;
		try { parsed = JSON.parse(line); } catch { continue; }
		if (!isRecord(parsed)) continue;
		const entry = parsed as NativeEntry;
		if (typeof entry.id !== "string") continue;
		byId.set(entry.id, entry);
		leafId = entry.id;
	}
	if (leafId === undefined) return { path, rows: [], hasMore: truncated };
	const rows: DisplayMessage[] = [];
	let id: string | null | undefined = leafId;
	const seen = new Set<string>();
	while (id !== null && id !== undefined && rows.length <= limit && !seen.has(id)) {
		seen.add(id);
		const entry = byId.get(id);
		if (!entry) break; // past the tail window
		const next = typeof entry.parentId === "string" ? entry.parentId : null;
		if (entry.type === "message" && isRecord(entry.message) && typeof entry.message.role === "string") rows.push({ index: 0, message: entry.message as AgentMessage });
		id = next;
	}
	rows.reverse();
	const hasMore = rows.length > limit;
	const sliced = hasMore ? rows.slice(rows.length - limit) : rows;
	// A cut byte window doesn't imply more rows if we reached this branch's root.
	const missingParent = truncated && id != null && !byId.has(id);
	return { path, rows: sliced.map((row, index) => ({ ...row, index })), hasMore: hasMore || missingParent };
}
