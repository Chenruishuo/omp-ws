// Plain-text renderings shared by the commands. Everything here is one line per
// fact so an agent reading the output can scan it; `--json` bypasses it.
import { homedir } from "node:os";
import { messageText, isRecord, skillPromptText, toolCallLabel } from "../shared/messages.ts";
import type { AgentMessage, ContentBlock, DisplayMessage, SessionStatus, SessionSummary } from "../shared/protocol.ts";
import { redact } from "./errors.ts";

export function id8(id: string): string {
	return id.slice(0, 8);
}

export function shortHome(path: string, home = homedir()): string {
	if (path === home) return "~";
	if (path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
	return path;
}

/** Compact relative age: `5s`, `3m`, `2h`, `4d`. */
export function age(ms: number, from = Date.now()): string {
	const delta = Math.max(0, from - ms);
	if (delta < 1000) return `${delta}ms`;
	const seconds = Math.floor(delta / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h`;
	return `${Math.floor(hours / 24)}d`;
}

/** Duration (run age) reads better with two units once it is long. */
export function duration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${seconds % 60 ? `${seconds % 60}s` : ""}`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
	return `${Math.floor(hours / 24)}d${hours % 24 ? `${hours % 24}h` : ""}`;
}

export function oneLine(text: string, max: number): string {
	const flat = redact(text).replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat;
}

/** Head + tail with a note, so a long row stays readable without hiding its end. */
export function clipLines(text: string, maxLines: number, maxChars = 8000): string {
	let out = redact(text);
	if (out.length > maxChars) out = `${out.slice(0, Math.floor(maxChars / 2))}\n… [${out.length - maxChars} chars cut] …\n${out.slice(-Math.floor(maxChars / 2))}`;
	const lines = out.split("\n");
	if (lines.length <= maxLines) return out;
	const head = Math.ceil(maxLines / 2), tail = maxLines - head;
	return [...lines.slice(0, head), `… [${lines.length - maxLines} lines cut] …`, ...lines.slice(-tail)].join("\n");
}

export function statusRank(status: SessionStatus): number {
	return status === "running" || status === "waiting" ? 0 : 1;
}

/** `running`/`waiting` first, then newest activity. */
export function sortForList(sessions: readonly SessionSummary[]): SessionSummary[] {
	return [...sessions].sort((a, b) => statusRank(a.status) - statusRank(b.status) || b.lastActivityAt - a.lastActivityAt);
}

export function modelName(summary: SessionSummary): string | undefined {
	return summary.model ? `${summary.model.provider}/${summary.model.id}` : undefined;
}

/** One `list` line: identity, state, markers, then ages. */
export function summaryLine(summary: SessionSummary, selfId: string | undefined, now = Date.now()): string {
	const parts: string[] = [];
	parts.push(`${summary.id === selfId ? "★" : ""}${id8(summary.id)}`);
	parts.push(summary.status);
	parts.push(oneLine(summary.title, 48) || "(untitled)");
	if (summary.feishuLinked === true) parts.push("⚭");
	if (summary.pendingUi > 0) parts.push(`ui:${summary.pendingUi}`);
	if (summary.queued > 0) parts.push(`q:${summary.queued}`);
	const model = modelName(summary);
	if (model !== undefined) parts.push(model);
	parts.push(shortHome(summary.cwd));
	const ages = [`last ${age(summary.lastActivityAt, now)} ago`];
	if (summary.status === "running" || summary.status === "waiting") {
		if (summary.runStartedAt !== undefined) ages.push(`run ${duration(now - summary.runStartedAt)}`);
		if (summary.lastProgressAt !== undefined) ages.push(`progress ${age(summary.lastProgressAt, now)} ago`);
	}
	parts.push(ages.join(", "));
	if (summary.ephemeral === true) parts.push("ephemeral");
	if (summary.folded === true) parts.push("folded");
	return parts.join(" · ");
}

function blockText(block: ContentBlock): string {
	if (block.type === "text" && typeof block.text === "string") return block.text;
	if (block.type === "thinking" && typeof block.thinking === "string") return block.thinking;
	return "";
}

/** Tool call labels of one assistant message. */
export function toolCalls(message: AgentMessage): string[] {
	if (!Array.isArray(message.content)) return [];
	const out: string[] = [];
	for (const block of message.content) {
		if (isRecord(block) && block.type === "toolCall" && typeof block.name === "string") out.push(toolCallLabel(block.name, block.arguments));
	}
	return out;
}

/**
 * Transcript row as plain lines, `full` keeps whole tool output and text.
 * Text rows are clipped too: a `tail` is for orientation, not for reading a novel.
 */
export function rowLines(row: DisplayMessage, full: boolean): string[] {
	const message = row.message;
	const prefix = `#${row.index} `;
	if (message.role === "user" || message.role === "custom") {
		const text = skillPromptText(message) ?? messageText(message);
		if (!text.trim()) return [`${prefix}${message.role}: (empty)`];
		const body = full ? clipLines(text, 400) : clipLines(text, 20, 4000);
		return [`${prefix}${message.role}: ${indentRest(body)}`];
	}
	if (message.role === "assistant") {
		const lines: string[] = [];
		const text = messageText(message);
		if (text.trim()) lines.push(`${prefix}assistant: ${indentRest(full ? clipLines(text, 400) : clipLines(text, 20, 4000))}`);
		for (const label of toolCalls(message)) lines.push(`${prefix}  → ${label}`);
		if (lines.length === 0) lines.push(`${prefix}assistant: (no text)`);
		return lines;
	}
	if (message.role === "toolResult" || message.role === "bashExecution") {
		const name = typeof message.toolName === "string" ? message.toolName : message.role;
		const text = message.role === "bashExecution" && typeof message.output === "string" ? message.output : messageText(message);
		const flag = message.isError === true ? " [error]" : "";
		const body = full ? text : clipLines(text, 2, 400);
		return [`${prefix}  ← ${name}${flag}: ${indentRest(body)}`];
	}
	if (message.role === "compactionSummary") {
		const summary = typeof message.summary === "string" ? oneLine(message.summary, 200) : "";
		return [`${prefix}[compaction] ${summary}`];
	}
	const text = messageText(message);
	return [`${prefix}${message.role}: ${indentRest(full ? clipLines(text, 400) : clipLines(text, 10, 2000))}`];
}

function indentRest(text: string): string {
	return text.replace(/\n/g, "\n    ");
}

/** Text of the message a human would call its content (no thinking blocks). */
export function visibleText(message: AgentMessage): string {
	if (!Array.isArray(message.content)) return messageText(message);
	return message.content.map(block => (block.type === "thinking" ? "" : blockText(block))).join("");
}
