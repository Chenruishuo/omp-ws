// omp 19.7 session/shake-delta.ts and agent/compaction/shake.ts. Replay only persisted
// edits to visible content, never the planner, usage counters or display-only metadata.
import { isRecord, type JsonRecord } from "../shared/messages.ts";

type Entry = JsonRecord & { id: string };

function nonnegative(n: unknown): n is number {
	return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function replaceText(m: JsonRecord, op: JsonRecord, replacement: string): string | unknown[] | undefined {
	const { blockIndex, start, end } = op;
	if (!nonnegative(start) || !nonnegative(end) || start >= end || !nonnegative(op.tokens) || typeof op.digest !== "string") return;
	const splice = (text: string) => {
		let until = end;
		if (end > text.length || Bun.hash.wyhash(text.slice(start, end), 0n).toString(16) !== op.digest) {
			// On disk, a long unsigned text may be truncated. Its persisted span has a separate digest.
			const p = op.persisted;
			if (!text.endsWith("\n\n[Session persistence truncated large content]") || !isRecord(p) || !nonnegative(p.end) ||
				p.end <= start || p.end > text.length || Bun.hash.wyhash(text.slice(start, p.end), 0n).toString(16) !== p.digest) return;
			until = p.end;
		}
		return text.slice(0, start) + replacement + text.slice(until);
	};
	if (typeof m.content === "string") return blockIndex === -1 ? splice(m.content) : undefined;
	if (!Array.isArray(m.content) || !nonnegative(blockIndex)) return;
	const blocks = m.content;
	const at = (index: number) => {
		const block = blocks[index];
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") return splice(block.text);
	};
	let index = blockIndex, text = at(index);
	if (text === undefined) {
		// An earlier image removal can shift slots. Never guess between equal spans.
		for (let i = 0; i < blocks.length; i++) {
			const candidate = at(i);
			if (candidate === undefined) continue;
			if (text !== undefined) return;
			index = i;
			text = candidate;
		}
		if (text === undefined) return;
	}
	const content = blocks.slice();
	content[index] = { ...blocks[index], text };
	return content;
}

function replaceResult(content: unknown[], op: JsonRecord, replacement: string): unknown[] | undefined {
	let hash = 0n, first = -1;
	for (const [i, block] of content.entries()) {
		if (!isRecord(block)) return;
		if (block.type !== "text") continue;
		if (typeof block.text !== "string") return;
		if (block.text && first < 0) first = i;
		hash = Bun.hash.wyhash(block.text, hash);
	}
	const digest = hash.toString(16);
	if (first < 0 || typeof op.digest !== "string" || (digest !== op.digest && digest !== op.persistedDigest)) return;
	const result: unknown[] = [];
	for (const [i, block] of content.entries()) {
		if (i === first) result.push({ type: "text", text: replacement });
		else if (isRecord(block) && block.type !== "text") result.push(block);
	}
	return result;
}

// Text offsets refer to a single pass's input; splice right-to-left before removing thinking.
function order(op: JsonRecord): number {
	if (op.kind === "images") return Infinity;
	if (op.kind === "thinking") return -3;
	if (op.kind === "toolExchange") return -2;
	return nonnegative(op.start) ? op.start : -1;
}

/** Input is the retained parent chain, newest first. No sibling, abandoned suffix or post-move hook
 * can supply evidence. Copy only changed entries: the raw tree still proves ownership of edits. */
export function projectShake(path: Entry[]): Map<string, Entry> {
	const projected = new Map<string, Entry>();
	if (!path.some(e => e.type === "custom" && e.customType === "shake-delta-v1")) return projected;
	const ancestors = new Map<string, Entry>();
	const update = (e: Entry, m: JsonRecord, content: unknown) => {
		const changed = e.type === "message" ? { ...e, message: { ...m, content } } : { ...e, content };
		ancestors.set(e.id, changed);
		projected.set(e.id, changed);
	};
	for (let i = path.length - 1; i >= 0; i--) {
		const event = path[i]!;
		if (event.type === "message" || event.type === "custom_message") ancestors.set(event.id, event);
		if (event.type !== "custom" || event.customType !== "shake-delta-v1") continue;
		const delta = event.data;
		if (!isRecord(delta) || !nonnegative(delta.at) || !Array.isArray(delta.ops)) continue;
		for (const op of delta.ops.filter(isRecord).sort((a, b) => order(b) - order(a))) {
			const e = typeof op.entryId === "string" ? ancestors.get(op.entryId) : undefined;
			if (!e) continue;
			const m = e.type === "message" ? e.message : e;
			if (!isRecord(m)) continue;
			const content = m.content;
			if (Array.isArray(content) && !content.every(isRecord)) continue;
			if (op.kind === "thinking" && m.role === "assistant" && Array.isArray(content)) {
				update(e, m, content.filter(b => b.type !== "thinking" && b.type !== "redactedThinking"));
				continue;
			}
			if (op.kind === "images" && Array.isArray(content) && content.some(b => b.type === "image")) {
				const kept = content.filter(b => b.type !== "image");
				update(e, m, kept.length ? kept : [{ type: "text", text: "[image removed]" }]);
				continue;
			}
			const { replacement, level } = op;
			if (typeof replacement !== "string" || !nonnegative(op.replacementTokens) || (level !== "compact" && level !== "elide" && level !== "collapse")) continue;
			if (op.kind === "block" || op.kind === "prose") {
				const changed = replaceText(m, op, replacement);
				if (changed !== undefined) update(e, m, changed);
				continue;
			}
			if (m.role !== "toolResult" || typeof op.toolCallId !== "string" || m.toolCallId !== op.toolCallId || !Array.isArray(content)) continue;
			if (op.kind === "toolResult") {
				const changed = replaceResult(content, op, replacement);
				if (changed) update(e, m, changed);
			} else if (op.kind === "toolExchange" && !m.collapsedAt && !m.collapsedStub && typeof op.assistantId === "string" &&
				typeof op.toolName === "string" && m.toolName === op.toolName && nonnegative(op.callTokens)) {
				const call = ancestors.get(op.assistantId), a = call?.message;
				if (!call || !isRecord(a) || a.role !== "assistant" || !Array.isArray(a.content) || !a.content.every(isRecord)) continue;
				const index = a.content.findIndex(b => b.type === "toolCall" && b.id === op.toolCallId && b.name === op.toolName);
				if (index < 0) continue;
				const blocks = a.content.slice();
				const { rawBlock: _raw, thoughtSignature: _signature, ...stub } = blocks[index]!;
				blocks[index] = { ...stub, arguments: {} };
				update(call, a, blocks);
				const recover = /— recover: ([^\s]+)/.exec(replacement);
				const text = `[collapsed 1 tool call (${op.toolName})${recover ? ` — recover: ${recover[1]}` : ""}]`;
				update(e, { ...m, collapsedStub: true }, [{ type: "text", text }]);
			}
		}
	}
	return projected;
}
