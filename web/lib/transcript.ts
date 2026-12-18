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
import { expectedFailureNote, isRecord, messageText, skillPromptText, toolCallLabel } from "../../src/shared/messages.ts";

/** `soft`: an error result that is an ordinary outcome (non-zero exit, refused edit); `note` says which. */
export type ToolStatus = "running" | "ok" | "error" | "soft" | "pending";

export interface ToolRow {
	key: string;
	toolCallId: string;
	name: string;
	args: unknown;
	label: string;
	status: ToolStatus;
	note?: string;
	/** The wire cut long arguments or output; expanding fetches them with `tool_detail`. */
	argsElided?: boolean;
	result?: ToolResultMessage;
	partial?: unknown;
	startedAt?: number;
}

function resultStatus(result: ToolResultMessage): Pick<ToolRow, "status" | "note"> {
	if (!result.isError) return { status: "ok" };
	// A cut result carries the note of its full output.
	const note = typeof result.failureNote === "string" ? result.failureNote || undefined : expectedFailureNote(result.toolName, messageText(result));
	return note ? { status: "soft", note } : { status: "error" };
}

export type TranscriptItem =
	| { kind: "user"; key: string; message: UserMessage; editSource?: DisplayMessage }
	| { kind: "text"; key: string; text: string; streaming: boolean }
	| { kind: "thinking"; key: string; text: string; streaming: boolean }
	| { kind: "image"; key: string; src: string }
	| { kind: "tools"; key: string; rows: ToolRow[] }
	| { kind: "error"; key: string; message: string }
	| { kind: "divider"; key: string; role: string; text: string };

/** The message index a committed row key starts at: `m12`, `m12.3` (a block), `tools-m12…` (a tool group). Live rows have none. */
export function rowMessageIndex(key: string): number | undefined {
	const m = /^(?:tools-)?m(\d+)/.exec(key);
	return m ? Number(m[1]) : undefined;
}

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

type ToolGroup = Extract<TranscriptItem, { kind: "tools" }>;

/** Keep consecutive calls in one group, including across message boundaries. */
function appendTool(items: TranscriptItem[], row: ToolRow): void {
	const last = items.at(-1);
	if (last?.kind === "tools") last.rows.push(row);
	else items.push({ kind: "tools", key: `tools-${row.key}`, rows: [row] });
}

/** Only rebuild the committed projection when the displayed page changes. */
export function prepareTranscript(messages: DisplayMessage[]) {
	const results = new Map<string, ToolResultMessage>();
	for (const dm of messages) {
		if (isToolResult(dm.message)) results.set(dm.message.toolCallId, dm.message);
	}
	const paired = new Set<string>();
	const items: TranscriptItem[] = [];

	const emitAssistant = (out: TranscriptItem[], message: AssistantMessage, key: string, live: boolean, running?: ReadonlyMap<string, RunningTool>) => {
		message.content.forEach((block, blockIndex) => {
			if (!isRecord(block)) return;
			const blockKey = `${key}.${blockIndex}`;
			const lastBlock = live && blockIndex === message.content.length - 1;
			if (block.type === "text" && typeof block.text === "string") {
				if (block.text.trim()) out.push({ kind: "text", key: blockKey, text: block.text, streaming: lastBlock });
			} else if (block.type === "thinking" && typeof block.thinking === "string") {
				if (block.thinking.trim()) out.push({ kind: "thinking", key: blockKey, text: block.thinking, streaming: lastBlock });
			} else if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
				out.push({ kind: "image", key: blockKey, src: `data:${block.mimeType};base64,${block.data}` });
			} else if (isToolCall(block)) {
				const result = results.get(block.id);
				if (result && !live) paired.add(block.id);
				const tool = running?.get(block.id);
				const status = result ? resultStatus(result) : { status: tool || live ? "running" as const : "pending" as const };
				appendTool(out, {
					key: blockKey,
					toolCallId: block.id,
					name: block.name,
					args: block.arguments,
					label: toolCallLabel(block.name, block.arguments),
					...status,
					...(block.argsElided ? { argsElided: true } : {}),
					...(result ? { result } : {}),
					...(tool ? { partial: tool.partial } : {}),
					...(tool ? { startedAt: tool.startedAt } : {}),
				});
			}
		});
		if (!live && message.stopReason === "error") {
			out.push({ kind: "error", key: `${key}.err`, message: message.errorMessage || "The model call failed." });
		}
		if (!live && message.stopReason === "aborted") {
			out.push({ kind: "divider", key: `${key}.abort`, role: "aborted", text: "Turn aborted" });
		}
	};

	for (const dm of messages) {
		const key = `m${dm.index}`;
		const message = dm.message;
		if (isToolResult(message)) {
			// The call can be outside the loaded page. Keep its result visible until it is paired.
			if (!paired.has(message.toolCallId)) appendTool(items, { key, toolCallId: message.toolCallId, name: message.toolName, args: {}, label: message.toolName,
				...resultStatus(message), result: message });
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
			emitAssistant(items, message, key, false);
			continue;
		}
		if (message.role === "custom" && message.display === false) continue;
		// Native unpack assumes a cross-machine project copy. Local moves never copy project files.
		if (message.role === "custom" && message.customType === "session-transfer" && isRecord(message.details) &&
			message.details.kind === "arrived" && typeof message.details.fromCwd === "string" && typeof message.details.cwd === "string") {
			items.push({ kind: "divider", key, role: "session transfer", text: `${message.details.fromCwd} → ${message.details.cwd}` });
			continue;
		}
		const text = messageText(message) || summarizeOther(message);
		items.push({ kind: "divider", key, role: dividerRole(message), text });
	}

	return {
		items,
		stream(streaming: BuildInput["streaming"], running: ReadonlyMap<string, RunningTool>) {
			const live: TranscriptItem[] = [];
			if (streaming && isAssistant(streaming.message)) emitAssistant(live, streaming.message, `live-${streaming.messageId}`, true, running);
			return live;
		},
	};
}

/** Replace only committed groups affected by an execution or the first live block. */
export function projectToolGroups(items: TranscriptItem[], running: ReadonlyMap<string, RunningTool>, continuation: ToolGroup | undefined,
	replace: (index: number, group: ToolGroup) => void): void {
	if (!running.size && !continuation) return;
	const start = running.size ? 0 : items.length - 1;
	for (let i = start; i < items.length; i++) {
		const group = items[i];
		if (group?.kind !== "tools") continue;
		let rows = group.rows;
		if (running.size) {
			for (let j = 0; j < group.rows.length; j++) {
				const row = group.rows[j]!;
				const tool = running.get(row.toolCallId);
				if (!tool) continue;
				if (rows === group.rows) rows = rows.slice();
				rows[j] = { ...row, status: row.result ? row.status : "running", partial: tool.partial, startedAt: tool.startedAt };
			}
		}
		if (continuation && i === items.length - 1) rows = rows.concat(continuation.rows);
		if (rows !== group.rows) replace(i, { ...group, rows });
	}
}

export function toolContinuation(items: TranscriptItem[], live: TranscriptItem[]): ToolGroup | undefined {
	return items.at(-1)?.kind === "tools" && live[0]?.kind === "tools" ? live[0] : undefined;
}

/** One-shot projection for read-only transcripts. */
export function buildTranscript({ messages, streaming, runningTools }: BuildInput): TranscriptItem[] {
	const history = prepareTranscript(messages);
	if (!streaming && !runningTools?.length) return history.items;
	const running = new Map(runningTools?.map(t => [t.toolCallId, t]));
	const live = history.stream(streaming, running);
	const continuation = toolContinuation(history.items, live);
	projectToolGroups(history.items, running, continuation, (i, group) => { history.items[i] = group; });
	for (let i = continuation ? 1 : 0; i < live.length; i++) history.items.push(live[i]!);
	return history.items;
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

function dividerRole(message: AgentMessage): string {
	if (message.role === "custom" && typeof message.customType === "string" && message.customType.trim()) {
		const customType = message.customType.trim();
		if (customType === "async-result") return "background result";
		if (customType === "async-notify") return "background update";
		if (customType === "irc:incoming") return "subagent message";
		return customType.replace(/[:_-]+/g, " ").trim();
	}
	return message.role;
}
