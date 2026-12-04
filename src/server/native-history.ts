import { isDeepStrictEqual } from "node:util";
import { isRecord, skillPromptText, slimMessage, type JsonRecord } from "../shared/messages.ts";
import type { AgentMessage, DisplayMessage, ImageContent, MessageEditSource } from "../shared/protocol.ts";
import { WorkspaceError } from "./hub-types.ts";
import { RpcError } from "./rpc-client.ts";

type Entry = JsonRecord & { id: string };

export function staleSelection(): WorkspaceError {
	return new WorkspaceError("This message is no longer an unambiguous target on the current branch. Reopen it from the conversation.", "stale_rewind");
}

export function imageBlock(value: unknown): value is ImageContent {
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

function sameContextItem(a: DisplayMessage, b: DisplayMessage): boolean {
	if (a.editKey?.startsWith("entry:") && b.editKey?.startsWith("entry:")) return a.editKey === b.editKey;
	const x = a.message, y = b.message;
	return x.role === y.role && x.timestamp === y.timestamp && x.customType === y.customType && x.toolCallId === y.toolCallId &&
		(x.content === undefined ? isDeepStrictEqual(x, y) : isDeepStrictEqual(x.content, y.content));
}

/** Native session_before_branch can skip live conversation restore while still committing the correct file.
 * Allow independent hook-added messages; never dispatch our prompt into the discarded turn or its old tail. */
export function assertRestoredContext(source: DisplayMessage[], cut: number, child: DisplayMessage[]): void {
	let first = 0;
	while (first < child.length && first < cut && sameContextItem(child[first]!, source[first]!)) first++;
	if (first === child.length) return; // Normal native restore: only the original prefix remains.
	const byTimestamp = new Map<unknown, DisplayMessage[]>();
	for (let i = first; i < child.length; i++) {
		const row = child[i]!;
		const bucket = byTimestamp.get(row.message.timestamp);
		if (bucket) bucket.push(row); else byTimestamp.set(row.message.timestamp, [row]);
	}
	for (let i = cut; i < source.length; i++) {
		const old = source[i]!;
		if (byTimestamp.get(old.message.timestamp)?.some(row => sameContextItem(old, row))) {
			throw new WorkspaceError("A native branch hook kept the old conversation context. Reopen the saved branch before sending.");
		}
	}
}

/** Native append-history includes abandoned siblings, bookkeeping, and ancestors before /clear. */
export class NativeHistory {
	readonly leafId: string | null;
	private readonly byId = new Map<string, Entry>();

	constructor(tree: unknown) {
		if (!isRecord(tree) || !Array.isArray(tree.entries) || (tree.leafId !== null && typeof tree.leafId !== "string")) {
			throw new RpcError("Malformed get_entries response");
		}
		this.leafId = tree.leafId;
		for (const e of tree.entries) {
			if (!isRecord(e) || typeof e.id !== "string" || this.byId.has(e.id)) throw new RpcError("Malformed native history entry");
			this.byId.set(e.id, e as Entry);
		}
	}

	private *active(stopAtReset = false): Generator<Entry> {
		let id: unknown = this.leafId;
		for (let n = 0; id !== null; n++) {
			const e = typeof id === "string" ? this.byId.get(id) : undefined;
			if (!e || n >= this.byId.size) throw new RpcError("Broken native history path");
			if (stopAtReset && e.type === "reset_boundary") return;
			if (e.type === "message" || e.type === "custom_message") yield e;
			id = e.parentId;
		}
	}

	/** The existing Rewind picker also accepts assistant/tool entries via native fork. */
	*rewindChoices(id?: string) {
		for (const e of this.active()) {
			if (id !== undefined && e.id !== id) continue;
			const custom = e.type === "custom_message";
			const m = custom ? e : e.message;
			if (!isRecord(m)) continue;
			const invoked = (custom || m.role === "custom") && m.attribution === "user" && (m.customType === "skill-prompt" || m.customType === "collab-prompt");
			const role = invoked ? "user" : m.role;
			if ((custom && !invoked) || typeof role !== "string") continue;
			yield { entryId: e.id, role, content: m.content, label: (invoked ? skillPromptText(m) : undefined) ?? m.content ?? m.command };
		}
	}

	/** Resolve only on an explicit edit. Without an ID, require one exact match even across abandoned siblings. */
	editSource(row: DisplayMessage, transcript: DisplayMessage[], openedId?: string): MessageEditSource {
		let match: Entry | undefined;
		const id = openedId ?? (row.editKey?.startsWith("entry:") ? row.editKey.slice(6) : undefined);
		if (id !== undefined) {
			match = this.byId.get(id);
			if (!match || !matches(row, match)) throw staleSelection();
		} else {
			for (const e of this.byId.values()) {
				if (!matches(row, e)) continue;
				if (match) throw staleSelection();
				match = e;
			}
			// A duplicated live delivery can have two display positions but only one saved entry.
			if (match) for (const other of transcript) {
				if (other !== row && other.editKey && matches(other, match)) throw staleSelection();
			}
		}
		if (match) for (const e of this.active(true)) {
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
