// Pure transcript shaping: pairs tool calls with their toolResult messages,
// groups consecutive tool rows, and flattens assistant content into renderable
// items. Shared by the live chat and the read-only subagent drawer.

import type {
	AgentMessage,
	AssistantMessage,
	ContentBlock,
	DisplayMessage,
	RunningTool,
	ToolCallContent,
	ToolResultMessage,
	UserMessage,
} from "../../src/shared/protocol.ts";
import { isRecord, messageText, skillPromptText, toolCallLabel } from "../../src/shared/messages.ts";

export type ToolStatus = "running" | "ok" | "error" | "pending";

export interface ToolRow {
	key: string;
	toolCallId: string;
	name: string;
	args: unknown;
	label: string;
	status: ToolStatus;
	result?: ToolResultMessage;
	partial?: unknown;
}

export type TranscriptItem =
	| { kind: "user"; key: string; message: UserMessage; editSource?: DisplayMessage }
	| { kind: "text"; key: string; text: string; streaming: boolean }
	| { kind: "thinking"; key: string; text: string; streaming: boolean }
	| { kind: "image"; key: string; src: string }
	| { kind: "tools"; key: string; rows: ToolRow[] }
	| { kind: "error"; key: string; message: string }
	| { kind: "divider"; key: string; role: string; text: string };

function isToolCall(block: ContentBlock): block is ToolCallContent {
	return block.type === "toolCall";
}

function isToolResult(message: AgentMessage): message is ToolResultMessage {
	return message.role === "toolResult" && typeof (message as ToolResultMessage).toolCallId === "string";
}

function isAssistant(message: AgentMessage): message is AssistantMessage {
	return message.role === "assistant" && Array.isArray(message.content);
}

function isUser(message: AgentMessage): message is UserMessage {
	return message.role === "user";
}

export interface BuildInput {
	messages: DisplayMessage[];
	streaming?: { messageId: string; message: AssistantMessage } | null;
	runningTools?: RunningTool[];
}

/** Builds render items. Tool results never appear as separate messages. */
export function buildTranscript({ messages, streaming, runningTools }: BuildInput): TranscriptItem[] {
	const results = new Map<string, ToolResultMessage>();
	for (const dm of messages) {
		if (isToolResult(dm.message)) results.set(dm.message.toolCallId, dm.message);
	}
	const running = new Set((runningTools ?? []).map(tool => tool.toolCallId));
	const partials = new Map((runningTools ?? []).map(tool => [tool.toolCallId, tool.partial]));

	const paired = new Set<string>();
	const items: TranscriptItem[] = [];
	const pushTool = (row: ToolRow) => {
		const last = items[items.length - 1];
		if (last?.kind === "tools") last.rows.push(row);
		else items.push({ kind: "tools", key: `tools-${row.key}`, rows: [row] });
	};

	const emitAssistant = (message: AssistantMessage, key: string, live: boolean) => {
		message.content.forEach((block, blockIndex) => {
			if (!isRecord(block)) return;
			const blockKey = `${key}.${blockIndex}`;
			const lastBlock = live && blockIndex === message.content.length - 1;
			if (block.type === "text" && typeof block.text === "string") {
				if (block.text.trim()) items.push({ kind: "text", key: blockKey, text: block.text, streaming: lastBlock });
			} else if (block.type === "thinking" && typeof block.thinking === "string") {
				if (block.thinking.trim()) items.push({ kind: "thinking", key: blockKey, text: block.thinking, streaming: lastBlock });
			} else if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
				items.push({ kind: "image", key: blockKey, src: `data:${block.mimeType};base64,${block.data}` });
			} else if (isToolCall(block)) {
				const result = results.get(block.id);
				if (result) paired.add(block.id);
				const status: ToolStatus = result ? (result.isError ? "error" : "ok") : running.has(block.id) || live ? "running" : "pending";
				pushTool({
					key: blockKey,
					toolCallId: block.id,
					name: block.name,
					args: block.arguments,
					label: toolCallLabel(block.name, block.arguments),
					status,
					...(result ? { result } : {}),
					...(partials.has(block.id) ? { partial: partials.get(block.id) } : {}),
				});
			}
		});
		if (!live && message.stopReason === "error") {
			items.push({ kind: "error", key: `${key}.err`, message: message.errorMessage || "The model call failed." });
		}
		if (!live && message.stopReason === "aborted") {
			items.push({ kind: "divider", key: `${key}.abort`, role: "aborted", text: "Turn aborted" });
		}
	};

	for (const dm of messages) {
		const key = `m${dm.index}`;
		const message = dm.message;
		if (isToolResult(message)) {
			// The call can be outside the loaded page. Keep its result visible until it is paired.
			if (!paired.has(message.toolCallId)) pushTool({ key, toolCallId: message.toolCallId, name: message.toolName, args: {}, label: message.toolName,
				status: message.isError ? "error" : "ok", result: message });
			continue;
		}
		if (isUser(message)) {
			items.push({ kind: "user", key, message, editSource: dm.editKey ? dm : undefined });
			continue;
		}
		if (dm.editKey && message.role === "custom") {
			// The server proved this is an authored skill/collaboration turn with displayable content.
			let content = message.content as UserMessage["content"];
			const command = skillPromptText(message);
			if (command !== undefined) {
				// Never present the expanded skill instructions as the user's own words.
				const images = Array.isArray(content) ? content.filter(b => b.type === "image") : undefined;
				content = images?.length ? [{ type: "text", text: command }, ...images] : command;
			}
			items.push({ kind: "user", key, editSource: dm, message: { role: "user", content } });
			continue;
		}
		if (isAssistant(message)) {
			emitAssistant(message, key, false);
			continue;
		}
		const text = messageText(message) || summarizeOther(message);
		items.push({ kind: "divider", key, role: message.role, text });
	}

	if (streaming && isAssistant(streaming.message)) {
		emitAssistant(streaming.message, `live-${streaming.messageId}`, true);
	}
	return items;
}

function summarizeOther(message: AgentMessage): string {
	const { role: _role, ...rest } = message;
	const json = JSON.stringify(rest);
	if (!json || json === "{}") return "";
	return json.length > 400 ? `${json.slice(0, 400)}…` : json;
}

/** Result text of a tool row (text blocks of the toolResult, or the partial). */
export function toolResultText(row: ToolRow): string {
	if (row.result) return messageText(row.result);
	if (row.partial !== undefined) {
		if (typeof row.partial === "string") return row.partial;
		if (isRecord(row.partial)) {
			const content = row.partial.content;
			if (Array.isArray(content)) {
				let text = "";
				for (const block of content) {
					if (isRecord(block) && block.type === "text" && typeof block.text === "string") text += block.text;
				}
				if (text) return text;
			}
			return JSON.stringify(row.partial, null, 2);
		}
	}
	return "";
}
