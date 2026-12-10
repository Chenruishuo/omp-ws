import { isDeepStrictEqual } from "node:util";
import { isRecord, skillPromptText, slimMessage, type JsonRecord } from "../shared/messages.ts";
import type { AgentMessage, DisplayMessage, ImageContent, MessageEditSource } from "../shared/protocol.ts";
import { WorkspaceError } from "./hub-types.ts";
import { RpcError } from "./rpc-client.ts";

type Entry = JsonRecord & { id: string };

export function staleSelection(): WorkspaceError {
	return new WorkspaceError("This message is no longer an unambiguous target on the current branch. Reopen it from the conversation.", "stale_rewind");
}

function imageBlock(value: unknown): value is ImageContent {
	return isRecord(value) && value.type === "image" && typeof value.mimeType === "string" && typeof value.data === "string";
}

function editable(m: JsonRecord, customEntry = false): boolean {
	if (m.synthetic === true || m.excludeFromContext === true) return false;
	if (customEntry || m.role === "custom") {
		if (m.attribution !== "user" || (m.customType !== "skill-prompt" && m.customType !== "collab-prompt")) return false;
		if (m.customType === "skill-prompt" && skillPromptText(m) === undefined) return false;
	} else if (m.role !== "user" || (m.attribution !== undefined && m.attribution !== "user")) return false;
	return typeof m.content === "string" || (Array.isArray(m.content) && m.content.every(b =>
		(isRecord(b) && b.type === "text" && typeof b.text === "string") || imageBlock(b)));
}

/** Trust an explicit ID only from the native envelope. An open message's own fields may be extension-authored. */
export function displayMessage(message: AgentMessage, index: number, entryId?: unknown): DisplayMessage {
	const row: DisplayMessage = { index, message: slimMessage(message) };
	if (editable(message)) {
		row.editKey = typeof entryId === "string" && entryId ? `entry:${entryId}` : crypto.randomUUID();
	}
	return row;
}

function matches(row: DisplayMessage, entry: Entry): boolean {
	const custom = entry.type === "custom_message";
	const m = custom ? entry : entry.type === "message" ? entry.message : undefined;
	if (!isRecord(m)) return false;
	const seen = row.message;
	const timestamp = custom && typeof m.timestamp === "string" ? Date.parse(m.timestamp) : m.timestamp;
	return (custom ? "custom" : m.role) === seen.role && m.attribution === seen.attribution && m.customType === seen.customType &&
		(seen.timestamp === undefined || timestamp === seen.timestamp) && editable(m, custom) && isDeepStrictEqual(m.content, seen.content) &&
		(m.customType !== "skill-prompt" || skillPromptText(m) === skillPromptText(seen));
}

export function sameContextItem(a: DisplayMessage, b: DisplayMessage): boolean {
	if (a.editKey?.startsWith("entry:") && b.editKey?.startsWith("entry:")) return a.editKey === b.editKey;
	const x = a.message, y = b.message;
	return x.role === y.role && x.timestamp === y.timestamp && x.attribution === y.attribution && x.customType === y.customType && x.toolCallId === y.toolCallId &&
		x.synthetic === y.synthetic && x.excludeFromContext === y.excludeFromContext && skillPromptText(x) === skillPromptText(y) &&
		(x.content === undefined ? isDeepStrictEqual(x, y) : isDeepStrictEqual(x.content, y.content));
}

/** What the model reads of a compaction summary; display and accounting fields (`warning`, `tokensAfter`) and the
 * replay offset derived from the path below (`historyRewriteAt`) can differ between projections of the same one. */
const SUMMARY_INPUT = ["summary", "timestamp", "blocks", "retainedPrompts", "images", "method", "providerPayload"] as const;

function sameSummary(a: DisplayMessage, b: DisplayMessage): boolean {
	const x = a.message as Record<string, unknown>, y = b.message as Record<string, unknown>;
	return y.role === "compactionSummary" && SUMMARY_INPUT.every(k => isDeepStrictEqual(x[k], y[k]));
}

export function isTranscriptPrefix(source: DisplayMessage[], current: DisplayMessage[], count = source.length): boolean {
	if (current.length < count) return false;
	for (let i = 0; i < count; i++) if (!sameContextItem(source[i]!, current[i]!)) return false;
	return true;
}

function represents(row: DisplayMessage | undefined, e: Entry): boolean {
	if (!row) return false;
	if (e.type === "branch_summary") return row.message.role === "branchSummary" && row.message.summary === e.summary;
	const message = e.type === "message" ? e.message : e.type === "custom_message"
		? { ...e, role: "custom", timestamp: typeof e.timestamp === "string" ? Date.parse(e.timestamp) : e.timestamp } : undefined;
	return isRecord(message) && typeof message.role === "string" && sameContextItem(row, { index: row.index, message: slimMessage(message as AgentMessage) });
}

function requiredAfterCompaction(e: Entry): boolean {
	if (e.type === "custom_message") return editable(e, true);
	if (e.type !== "message" || !isRecord(e.message)) return false;
	const m = e.message;
	return editable(m) || (m.role === "assistant" && (m.stopReason === "stop" || m.stopReason === "length") &&
		Array.isArray(m.content) && m.content.length > 0 && m.content.every(b => isRecord(b) && b.type === "text"));
}

/** Native append-history includes abandoned siblings, bookkeeping, and ancestors before /clear. */
export class NativeHistory {
	readonly leafId: string | null;
	private readonly entries: Entry[];
	private readonly positions = new Map<string, number>();

	constructor(tree: unknown, private readonly since?: string) {
		if (!isRecord(tree) || !Array.isArray(tree.entries) || (tree.leafId !== null && typeof tree.leafId !== "string")) {
			throw new RpcError("Malformed get_entries response");
		}
		this.leafId = tree.leafId;
		this.entries = tree.entries as Entry[];
		for (let i = 0; i < this.entries.length; i++) {
			const e = this.entries[i];
			if (!isRecord(e) || typeof e.id !== "string" || this.positions.has(e.id)) throw new RpcError("Malformed native history entry");
			this.positions.set(e.id, i);
		}
	}

	get cursor(): string | undefined { return this.entries.at(-1)?.id ?? this.since; }

	/** To reread an opened target including any in-place edits to its attachments. */
	beforeEntry(id: string): string | undefined {
		const pos = this.positions.get(id);
		if (pos === undefined) throw staleSelection();
		return this.entries[pos - 1]?.id ?? this.since;
	}

	private entry(id: unknown): Entry | undefined {
		const pos = typeof id === "string" ? this.positions.get(id) : undefined;
		return pos === undefined ? undefined : this.entries[pos];
	}

	private *path(from = this.leafId): Generator<Entry> {
		let id: unknown = from;
		for (let n = 0; id !== null; n++) {
			const e = this.entry(id);
			// A partial read can prove only membership within the returned suffix.
			if (!e && this.since && typeof id === "string") return;
			if (!e || n >= this.entries.length) throw new RpcError("Broken native history path");
			yield e;
			id = e.parentId;
		}
	}

	/** New appends are fine; a different path (even one sharing the selected user) is not. */
	continuesFrom(leaf: string | null): boolean {
		for (const e of this.path()) {
			if (e.id === leaf) return true;
			if (e.type === "reset_boundary") return false;
		}
		return leaf === null;
	}

	/** A compaction appended after `selected` on the current path: the live context may summarize `selected` away. */
	compactedAfter(selected: string): boolean {
		for (const e of this.path()) {
			if (e.id === selected) return false;
			if (e.type === "compaction") return true;
		}
		return false;
	}

	/**
	 * False requests a full post-hook read: the live context needs proof against retained native ancestors.
	 * `abandoned`: what the move leaves behind and a hook must not re-inject (default: the source after `cut`).
	 */
	verifyNavigationFrom(before: NativeHistory, selected: string, source: DisplayMessage[], cut: number, rows: DisplayMessage[],
		abandoned = source.slice(cut)): boolean {
		const parent = before.entry(selected)?.parentId;
		if (parent !== null && typeof parent !== "string") throw staleSelection();
		// Only entries appended AFTER the pre-navigation read can be hook additions. An old sibling is
		// never a valid destination, even when its contents look exactly like an independent hook notice.
		const cursor = before.cursor;
		if (cursor === undefined) throw staleSelection();
		const boundary = this.since === cursor ? -1 : this.positions.get(cursor);
		if (boundary === undefined) throw staleSelection();
		let prefix = rows.length, id: unknown = this.leafId;
		for (let n = 0; id !== parent; n++) {
			const pos = typeof id === "string" ? this.positions.get(id) : undefined;
			if (pos === undefined || pos <= boundary || n >= this.entries.length) throw staleSelection();
			const e = this.entries[pos]!;
			if (e.type === "reset_boundary") throw staleSelection();
			if (represents(rows[prefix - 1], e)) prefix--;
			id = e.parentId;
		}
		// A compaction appended AFTER this target used to project a summary in place of its earlier ancestors.
		const crossedCompaction = before.compactedAfter(selected);
		if (crossedCompaction || prefix !== cut || !isTranscriptPrefix(source, rows, cut)) {
			if (this.since !== undefined) return false;
			this.assertAncestorContext(parent, rows, prefix, crossedCompaction);
			if (!crossedCompaction) {
				// Rebuild can sanitize failed/incomplete work even without compaction. It must still retain the live
				// summary, the user's earlier requests and completed text replies; a truncated hook context is not a restore.
				let next = 0;
				for (let i = 0; i < cut; i++) {
					const old = source[i]!, m = old.message;
					if (!old.editKey && m.role !== "compactionSummary" && !(m.role === "assistant" && (m.stopReason === "stop" || m.stopReason === "length") &&
						Array.isArray(m.content) && m.content.some(block => block.type === "text" && block.text))) continue;
					while (next < prefix && !(m.role === "compactionSummary" ? sameSummary(old, rows[next]!) : sameContextItem(old, rows[next]!))) next++;
					if (next === prefix) throw staleSelection();
					next++;
				}
			}
		}
		// A hook may add an independent entry, but must not re-inject one of the abandoned messages.
		for (let i = prefix; i < rows.length; i++) for (const gone of abandoned) {
			if (sameContextItem(rows[i]!, gone)) throw staleSelection();
		}
		return true;
	}

	private assertAncestorContext(parent: string | null, rows: DisplayMessage[], count: number, crossedCompaction: boolean): void {
		let compaction: Entry | undefined;
		let missingKeptTurn = false;
		for (const e of this.path(parent)) {
			if (e.type === "reset_boundary") break;
			// The native context projection can omit raw entries (e.g. a failed assistant or incomplete tool batch).
			// Prove every returned live row belongs to the retained path, in order; do not reimplement those filters.
			if (represents(rows[count - 1], e)) count--;
			else if (e.type === "compaction" && !compaction) compaction = e;
			else if (crossedCompaction && requiredAfterCompaction(e)) {
				if (!compaction) throw staleSelection(); // after the retained summary, or no summary at all
				missingKeptTurn = true;
			}
			if (e.id === compaction?.firstKeptEntryId) {
				// A provider replacement can stand in for the original kept turns. A regular summary
				// cannot: everything down to its actual first-kept ancestor is still in the live window.
				const preserve = compaction.preserveData;
				if (missingKeptTurn && !(isRecord(preserve) && isRecord(preserve.openaiRemoteCompaction))) throw staleSelection();
				break;
			}
		}
		if (compaction) {
			const summary = rows[count - 1]?.message;
			if (summary?.role === "compactionSummary" && summary.summary === compaction.summary) count--;
			else if (crossedCompaction) throw staleSelection();
		}
		if (count !== 0) throw staleSelection();
	}

	/** Resolve only on an explicit edit. Without an ID, require one exact match even across abandoned siblings. */
	editSource(row: DisplayMessage, transcript: DisplayMessage[], openedId?: string): MessageEditSource {
		let match: Entry | undefined;
		const id = openedId ?? (row.editKey?.startsWith("entry:") ? row.editKey.slice(6) : undefined);
		if (id !== undefined) {
			match = this.entry(id);
			if (!match || !matches(row, match)) throw staleSelection();
		} else {
			for (const e of this.entries) {
				if (!matches(row, e)) continue;
				if (match) throw staleSelection();
				match = e;
			}
			// A duplicated live delivery can have two display positions but only one saved entry.
			if (match) for (const other of transcript) {
				if (other !== row && other.editKey && matches(other, match)) throw staleSelection();
			}
		}
		if (match) for (const e of this.path()) {
			if (e.type === "reset_boundary") break;
			if (e !== match) continue;
			const m = (e.type === "custom_message" ? e : e.message) as JsonRecord;
			let text = typeof m.content === "string" ? m.content : "";
			const images: ImageContent[] = [];
			if (Array.isArray(m.content)) for (const b of m.content) {
				if (imageBlock(b)) images.push(b);
				else if (m.customType !== "skill-prompt") text += b.text;
			}
			return { entryId: e.id, text: skillPromptText(m) ?? text, images };
		}
		throw staleSelection();
	}
}
