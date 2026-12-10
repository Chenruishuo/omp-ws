// Browser-wire projection of transcript rows. The transcript renders tool calls as
// collapsed one-line rows, so most of a snapshot's bytes (tool output, tool-result
// images and details, compaction blocks) are never looked at. Rows keep enough to
// render collapsed (label, status, the output tail that carries an exit code) and
// say what they left out; the full row stays in the session and `tool_detail`
// returns it when a row is expanded. Feishu and the session itself keep full rows.
import type { AgentMessage, DisplayMessage, OmpFrame, SessionEvent, SessionSnapshot } from "../shared/protocol.ts";
import { expectedFailureNote, isRecord, messageText, type JsonRecord } from "../shared/messages.ts";

const RESULT_HEAD = 1500;
const RESULT_TAIL = 500;
const ARG_MAX = 2000;

const projected = new WeakMap<AgentMessage, AgentMessage>();

function capText(text: string): string {
	if (text.length <= RESULT_HEAD + RESULT_TAIL) return text;
	return `${text.slice(0, RESULT_HEAD)}\n\n… [${text.length - RESULT_HEAD - RESULT_TAIL} chars not loaded] …\n\n${text.slice(-RESULT_TAIL)}`;
}

function projectResult(message: AgentMessage): AgentMessage {
	// `failureNote` is this projection's own field; never forward one the message happened to carry.
	const { details: _details, failureNote: _failureNote, ...rest } = message;
	const out: JsonRecord = rest;
	let elided = false;
	if (Array.isArray(message.content)) {
		out.content = message.content.flatMap(block => {
			if (!isRecord(block)) return [block];
			if (block.type === "image") return [];
			if (block.type === "text" && typeof block.text === "string") {
				const text = capText(block.text);
				if (text !== block.text) elided = true;
				return [{ ...block, text }];
			}
			return [block];
		});
	}
	if (typeof message.output === "string") {
		const output = capText(message.output);
		if (output !== message.output) { out.output = output; elided = true; }
	}
	if (elided) {
		out.elided = true;
		// Status comes from the full output; a cut can hide the words it is read from.
		if (message.isError === true && message.role === "toolResult") out.failureNote = expectedFailureNote(String(message.toolName), messageText(message)) ?? "";
	}
	return out as AgentMessage;
}

function projectAssistant(message: AgentMessage): AgentMessage {
	if (!Array.isArray(message.content)) return message;
	let changed = false;
	const content = message.content.map(block => {
		if (!isRecord(block)) return block;
		if (block.type === "thinking") {
			// Provider signatures only matter when replaying the message to the model.
			const keys = Object.keys(block).filter(key => /signature/i.test(key));
			if (!keys.length) return block;
			changed = true;
			return Object.fromEntries(Object.entries(block).filter(([key]) => !keys.includes(key)));
		}
		if (block.type !== "toolCall" || !isRecord(block.arguments)) return block;
		let args: JsonRecord | undefined;
		for (const [key, value] of Object.entries(block.arguments)) {
			if (typeof value !== "string" || value.length <= ARG_MAX) continue;
			args ??= { ...block.arguments };
			args[key] = `${value.slice(0, ARG_MAX)}… [${value.length - ARG_MAX} chars not loaded]`;
		}
		if (!args) return block;
		changed = true;
		return { ...block, arguments: args, argsElided: true };
	});
	return changed ? { ...message, content } : message;
}

/** What the browser transcript needs of one message; the input is never mutated. */
export function wireMessage(message: AgentMessage): AgentMessage {
	let out = projected.get(message);
	if (out) return out;
	if (message.role === "toolResult" || message.role === "bashExecution") out = projectResult(message);
	else if (message.role === "assistant") out = projectAssistant(message);
	else if (message.role === "compactionSummary") {
		const { blocks: _blocks, images: _images, ...rest } = message;
		out = rest as AgentMessage;
	} else out = message;
	projected.set(message, out);
	return out;
}

function wireRow(row: DisplayMessage): DisplayMessage {
	const message = wireMessage(row.message);
	return message === row.message ? row : { ...row, message };
}

export function wireRows(rows: DisplayMessage[]): DisplayMessage[] {
	return rows.map(wireRow);
}

export function wireSnapshot(snapshot: SessionSnapshot): SessionSnapshot {
	return { ...snapshot, messages: wireRows(snapshot.messages) };
}

function wireFrame(frame: OmpFrame): OmpFrame {
	if ((frame.type === "message_start" || frame.type === "message_end") && isRecord(frame.message) && (frame.message.role === "toolResult" || frame.message.role === "bashExecution")) {
		return { ...frame, message: wireMessage(frame.message as AgentMessage) };
	}
	// The browser only clears the running row on this frame; the result arrives as a message row.
	if (frame.type === "tool_execution_end" && "result" in frame) {
		const { result: _result, ...rest } = frame;
		return { ...rest, type: frame.type };
	}
	return frame;
}

export function wireEvent(event: SessionEvent): SessionEvent {
	if (event.kind === "message") return { ...event, message: wireRow(event.message) };
	if (event.kind === "omp") {
		const frame = wireFrame(event.frame);
		return frame === event.frame ? event : { ...event, frame };
	}
	return event;
}
