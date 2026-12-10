// Pure helpers shared by server, browser and Feishu bridge.
import type { AgentMessage, AssistantDeltaEvent, AssistantMessage, ContentBlock, OmpFrame } from "./protocol.ts";

/** Detail payloads above this size (JSON chars) are dropped before forwarding. */
export const MAX_DETAILS_CHARS = 32 * 1024;
/** Text blocks of tool results above this size are cut (head + tail kept). */
export const MAX_TOOL_TEXT_CHARS = 64 * 1024;

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function isBlock(value: unknown): value is ContentBlock {
	return isRecord(value) && typeof value.type === "string";
}

/**
 * Applies one delta-mode `assistantMessageEvent` to the message being rebuilt and
 * returns it (mutated in place; `start` returns a fresh copy).
 * Contract (omp://rpc.md, `messageUpdates: "delta"`): `*_start` carries an emptied
 * block shell, deltas append, `*_end` is authoritative for the block's content.
 * Tool-call argument deltas are JSON fragments, buffered in `partialJson`.
 */
export function applyAssistantDelta(message: AssistantMessage, event: AssistantDeltaEvent): AssistantMessage {
	const ev: JsonRecord = event;
	if (ev.type === "start" && isRecord(ev.message) && Array.isArray(ev.message.content)) {
		return structuredClone({ ...ev.message, role: "assistant", content: ev.message.content });
	}
	const index = typeof ev.contentIndex === "number" ? ev.contentIndex : -1;
	if (index < 0) return message;
	const content = message.content;
	switch (ev.type) {
		case "text_start":
		case "thinking_start":
		case "toolcall_start": {
			if (!isBlock(ev.block)) return message;
			const block: JsonRecord & ContentBlock = structuredClone(ev.block);
			if (block.type === "text") block.text = "";
			if (block.type === "thinking") block.thinking = "";
			if (block.type === "toolCall") {
				block.arguments = {};
				block.partialJson = "";
			}
			content[index] = block;
			return message;
		}
		case "text_delta":
		case "thinking_delta":
		case "toolcall_delta": {
			const delta = str(ev.delta);
			const existing = content[index];
			const block: JsonRecord & ContentBlock = existing ?? placeholderBlock(ev.type);
			content[index] = block;
			if (block.type === "text") block.text = str(block.text) + delta;
			else if (block.type === "thinking") block.thinking = str(block.thinking) + delta;
			else if (block.type === "toolCall") {
				block.partialJson = str(block.partialJson) + delta; // only toolcall_end guarantees complete arguments
			}
			return message;
		}
		case "text_end":
			content[index] = { ...(isRecord(ev.block) ? ev.block : {}), type: "text", text: str(ev.content) };
			return message;
		case "thinking_end":
			content[index] = { ...(isRecord(ev.block) ? ev.block : {}), type: "thinking", thinking: str(ev.content) };
			return message;
		case "toolcall_end":
			if (isBlock(ev.toolCall)) content[index] = structuredClone(ev.toolCall);
			return message;
		case "image_end":
			if (isBlock(ev.content)) content[index] = structuredClone(ev.content);
			return message;
		default:
			return message;
	}
}

function placeholderBlock(type: unknown): JsonRecord & ContentBlock {
	if (type === "thinking_delta") return { type: "thinking", thinking: "" };
	if (type === "toolcall_delta") return { type: "toolCall", id: "", name: "", arguments: {}, partialJson: "" };
	return { type: "text", text: "" };
}


function cutText(text: string, max: number): string {
	if (text.length <= max) return text;
	const half = Math.floor(max / 2);
	return `${text.slice(0, half)}\n\n… [${text.length - max} chars elided by omp-ws] …\n\n${text.slice(-half)}`;
}

function slimDetails(details: unknown): unknown {
	if (!isRecord(details)) return details;
	const { trace: _trace, syntax: _syntax, ...rest } = details;
	const size = JSON.stringify(rest).length;
	if (size > MAX_DETAILS_CHARS) return { detailsDropped: true, size };
	return rest;
}

function slimContent(content: unknown): unknown {
	if (!Array.isArray(content)) return content;
	return content.map(block => {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text.length > MAX_TOOL_TEXT_CHARS) {
			return { ...block, text: cutText(block.text, MAX_TOOL_TEXT_CHARS) };
		}
		return block;
	});
}

function slimResultLike(value: unknown): unknown {
	if (!isRecord(value)) return value;
	return { ...value, content: slimContent(value.content), details: slimDetails(value.details) };
}

/** Removes heavy, display-irrelevant payloads from a transcript message. Returns a new object when changed. */
export function slimMessage<T extends AgentMessage>(message: T): T {
	if (message.role !== "toolResult" && message.role !== "bashExecution") return message;
	const slim: T = { ...message };
	const record: JsonRecord = slim;
	if ("details" in record) record.details = slimDetails(record.details);
	if ("content" in record) record.content = slimContent(record.content);
	if (typeof record.output === "string") record.output = cutText(record.output, MAX_TOOL_TEXT_CHARS);
	return slim;
}

function isAgentMessage(value: unknown): value is AgentMessage {
	return isRecord(value) && typeof value.role === "string";
}

/**
 * Sanitizes an omp frame for forwarding: drops `agent_end.messages` and `turn_end`
 * payloads (already delivered via message_end), slims tool results and partials.
 */
export function slimFrame(frame: OmpFrame): OmpFrame {
	switch (frame.type) {
		case "agent_end": {
			const { messages: _messages, ...rest } = frame;
			return { ...rest, type: frame.type };
		}
		case "turn_end": {
			const { message: _message, toolResults: _toolResults, ...rest } = frame;
			return { ...rest, type: frame.type };
		}
		case "message_start":
		case "message_end":
			return isAgentMessage(frame.message) ? { ...frame, message: slimMessage(frame.message) } : frame;
		case "tool_execution_update":
			return "partialResult" in frame ? { ...frame, partialResult: slimResultLike(frame.partialResult) } : frame;
		case "tool_execution_end":
			return "result" in frame ? { ...frame, result: slimResultLike(frame.result) } : frame;
		default:
			return frame;
	}
}

/** Recover the authored skill invocation, never its expanded instructions. Legacy sessions predate details.prompt. */
export function skillPromptText(message: JsonRecord): string | undefined {
	const d = message.details;
	if (message.customType !== "skill-prompt" || !isRecord(d)) return undefined;
	if (typeof d.prompt === "string" && d.prompt) return d.prompt;
	if (typeof d.name === "string" && d.name) return `/skill:${d.name}${typeof d.args === "string" && d.args ? ` ${d.args}` : ""}`;
	return undefined;
}

/** Plain text of a message's text blocks (user string content included). */
export function messageText(message: AgentMessage): string {
	const content: unknown = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const block of content) {
		if (isRecord(block) && block.type === "text") text += str(block.text);
	}
	return text;
}

const BASH_EXIT = /(?:\[exit code (\d+)\]|Command exited with code (\d+))\s*$/;
const EDIT_REFUSAL = /\brejected\b|never displayed|were not fully displayed|already targeted by another hunk|does not exist \(file has \d+ lines\)/;

/**
 * Note for an error result that is an ordinary outcome, not a tool fault: a bash command that ran and
 * exited non-zero (126/127 mean it could not run), or an edit its guards refused. Undefined otherwise.
 */
export function expectedFailureNote(toolName: string, text: string): string | undefined {
	if (toolName === "bash") {
		const m = BASH_EXIT.exec(text.slice(-200));
		const code = m ? m[1] ?? m[2] : undefined;
		return code !== undefined && code !== "126" && code !== "127" ? `exit ${code}` : undefined;
	}
	return toolName === "edit" && EDIT_REFUSAL.test(text) ? "rejected" : undefined;
}

/** Short one-line label for a tool call, e.g. `bash: git status`. */
export function toolCallLabel(name: string, args: unknown): string {
	const a = isRecord(args) ? args : {};
	const pick = a.command ?? a.cmd ?? a.path ?? a.pattern ?? a.query ?? a.url ?? a.i ?? a.title;
	const one = str(pick).replace(/\s+/g, " ").trim();
	return one ? `${name}: ${one.length > 120 ? `${one.slice(0, 117)}…` : one}` : name;
}
