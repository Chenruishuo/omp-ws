// Composer input history: merges persisted global prompts with the current session's
// authored user messages, supporting CLI-style ArrowUp/ArrowDown navigation with draft preservation.
import type { DisplayMessage } from "../../src/shared/protocol.ts";
import { isRecord, skillPromptText } from "../../src/shared/messages.ts";

const STORAGE_KEY = "ompws.promptHistory";
const MAX_HISTORY = 150;
const MAX_STORAGE_BYTES = 64 * 1024;

export interface PromptHistoryItem {
	text: string;
	at: number;
}

export interface HistoryNavState {
	/** -1 when editing live draft; 0 = most recent entry, N-1 = oldest entry. */
	index: number;
	draft: string;
	/** Frozen candidate snapshot captured when browsing begins so live updates never shift/out-of-bounds the index. */
	snapshot: string[];
	/** Exact recalled text before any user edit; allows rapid Up/Down past multiline entries. */
	recalled: string | null;
	/** Cursor offset placed programmatically on recall; rapid stepping stops if the user moves the cursor or selects text. */
	recalledCursor: number | null;
}

export const INITIAL_HISTORY_NAV: HistoryNavState = {
	index: -1,
	draft: "",
	snapshot: [],
	recalled: null,
	recalledCursor: null,
};

export function loadPromptHistory(): PromptHistoryItem[] {
	try {
		if (typeof localStorage === "undefined") return [];
		const raw = localStorage.getItem(STORAGE_KEY);
		if (!raw) return [];
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		const items: PromptHistoryItem[] = [];
		for (let i = 0; i < parsed.length; i++) {
			const entry = parsed[i];
			if (typeof entry === "string" && entry.trim()) {
				items.push({ text: entry, at: i + 1 });
			} else if (isRecord(entry) && typeof entry.text === "string" && entry.text.trim() && typeof entry.at === "number") {
				items.push({ text: entry.text, at: entry.at });
			}
		}
		return items.slice(-MAX_HISTORY);
	} catch {
		return [];
	}
}

export function clearPromptHistory(): void {
	try {
		if (typeof localStorage !== "undefined") localStorage.removeItem(STORAGE_KEY);
	} catch {
		/* private mode */
	}
}

export function recordPromptHistory(text: string, now = Date.now()): PromptHistoryItem[] {
	const trimmed = text.trim();
	const current = loadPromptHistory();
	if (!trimmed) return current;
	const next = current.filter(item => item.text !== text);
	next.push({ text, at: now });
	const clamped = next.slice(-MAX_HISTORY);
	// Enforce byte budget from oldest entries first so giant pastes don't blow localStorage quota.
	let bytes = 0;
	let start = clamped.length;
	for (let i = clamped.length - 1; i >= 0; i--) {
		const size = clamped[i]!.text.length * 2 + 24;
		if (bytes + size > MAX_STORAGE_BYTES && i < clamped.length - 1) break;
		bytes += size;
		start = i;
	}
	const trimmedByBytes = clamped.slice(start);
	try {
		if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmedByBytes));
	} catch {
		/* quota exceeded or private mode */
	}
	return trimmedByBytes;
}

function extractUserEntry(row: DisplayMessage, fallbackAt: number): PromptHistoryItem | null {
	const msg = row.message;
	if (msg.synthetic === true || msg.excludeFromContext === true) return null;
	const ts = typeof msg.timestamp === "number" ? msg.timestamp : fallbackAt;
	if (msg.role === "custom") {
		if (!row.editKey) return null;
		const skill = skillPromptText(msg);
		if (skill !== undefined) return skill.trim() ? { text: skill, at: ts } : null;
		if (typeof msg.content === "string") return msg.content.trim() ? { text: msg.content, at: ts } : null;
		return null;
	}
	if (msg.role !== "user") return null;
	if (msg.attribution !== undefined && msg.attribution !== "user") return null;
	if (typeof msg.content === "string") return msg.content.trim() ? { text: msg.content, at: ts } : null;
	if (!Array.isArray(msg.content)) return null;
	const parts: string[] = [];
	for (const block of msg.content) {
		if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	const joined = parts.join("\n");
	return joined.trim() ? { text: joined, at: ts } : null;
}

/** Combine global history with the active session's authored user turns ordered chronologically, deduplicating by recency. */
export function buildPromptHistory(messages: DisplayMessage[], globalHistory: PromptHistoryItem[]): string[] {
	const tagged: { text: string; at: number; order: number }[] = [];
	let seq = 0;
	for (const item of globalHistory) {
		if (item.text.trim()) tagged.push({ text: item.text, at: item.at, order: seq++ });
	}
	for (let i = 0; i < messages.length; i++) {
		const item = extractUserEntry(messages[i]!, i + 1);
		if (item) tagged.push({ text: item.text, at: item.at, order: seq++ });
	}
	tagged.sort((a, b) => (a.at !== b.at ? a.at - b.at : a.order - b.order));
	const seen = new Set<string>();
	const reversed: string[] = [];
	for (let i = tagged.length - 1; i >= 0; i--) {
		const text = tagged[i]!.text;
		if (seen.has(text)) continue;
		seen.add(text);
		reversed.push(text);
	}
	reversed.reverse();
	return reversed.slice(-MAX_HISTORY);
}

export function isOnFirstLine(text: string, selectionStart: number, selectionEnd: number): boolean {
	return selectionStart === selectionEnd && !text.slice(0, selectionStart).includes("\n");
}

export function isOnLastLine(text: string, selectionStart: number, selectionEnd: number): boolean {
	return selectionStart === selectionEnd && !text.slice(selectionEnd).includes("\n");
}

export function canStepHistory(
	direction: "up" | "down",
	text: string,
	selectionStart: number,
	selectionEnd: number,
	nav: HistoryNavState,
): boolean {
	if (selectionStart !== selectionEnd) return false;
	if (direction === "down" && nav.index === -1) return false;
	if (nav.index !== -1 && nav.recalled !== null && text === nav.recalled && selectionStart === nav.recalledCursor) {
		return true;
	}
	return direction === "up"
		? isOnFirstLine(text, selectionStart, selectionEnd)
		: isOnLastLine(text, selectionStart, selectionEnd);
}

export function stepPromptHistory(
	nav: HistoryNavState,
	direction: "up" | "down",
	currentText: string,
	entries: string[],
): { text: string; nav: HistoryNavState } | null {
	if (direction === "up") {
		if (nav.index === -1) {
			if (entries.length === 0) return null;
			const snapshot = entries.slice();
			const text = snapshot[snapshot.length - 1]!;
			return { text, nav: { index: 0, draft: currentText, snapshot, recalled: text, recalledCursor: text.length } };
		}
		const list = nav.snapshot;
		if (list.length === 0 || nav.index >= list.length - 1) return null;
		const nextIndex = nav.index + 1;
		const pos = list.length - 1 - nextIndex;
		if (pos < 0 || pos >= list.length) return null;
		const text = list[pos]!;
		return { text, nav: { index: nextIndex, draft: nav.draft, snapshot: list, recalled: text, recalledCursor: text.length } };
	}
	if (nav.index === -1) return null;
	if (nav.index === 0) {
		return { text: nav.draft, nav: INITIAL_HISTORY_NAV };
	}
	const list = nav.snapshot;
	const nextIndex = Math.min(nav.index - 1, list.length - 1);
	if (nextIndex < 0 || list.length === 0) {
		return { text: nav.draft, nav: INITIAL_HISTORY_NAV };
	}
	const pos = list.length - 1 - nextIndex;
	if (pos < 0 || pos >= list.length) {
		return { text: nav.draft, nav: INITIAL_HISTORY_NAV };
	}
	const text = list[pos]!;
	return { text, nav: { index: nextIndex, draft: nav.draft, snapshot: list, recalled: text, recalledCursor: text.length } };
}
