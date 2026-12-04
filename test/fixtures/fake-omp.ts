#!/usr/bin/env bun
// Scripted omp --mode rpc-ui stand-in for server tests. Speaks enough of the
// RPC protocol (omp://rpc.md) to exercise OmpRpcClient and WorkspaceSession:
//
//   - ready (v1 advertising [1,2]) + negotiate_protocol
//   - set_event_filter / set_subagent_subscription / set_host_tools / set_* commands
//   - get_state / get_messages_page / get_messages / get_available_commands / get_subagents
//   - prompt turns scripted by the prompt text:
//       SAY <text>      stream an assistant text reply (delta events)
//       TOOL            a bash tool call with tool_execution_* frames
//       HOST            a host_tool_call (canvas_show) round trip
//       UI confirm|form an extension_ui_request, waits for its response
//       BIG <n>         an assistant reply of n chars (chunked after v2 when oversized)
//       CRASH           exit(3) immediately, without a response
//   - oversized stdout frames split into rpc_chunk after v2 (FAKE_MAX_FRAME, default 1 MiB)
//   - exits 0 on stdin EOF
//
// Env knobs: FAKE_HISTORY_COUNT (seed N user/assistant pairs), FAKE_DELAY_MS
// (per-delta delay, default 2), FAKE_MAX_FRAME, FAKE_PAGE_FAIL=busy (fail
// get_messages_page with session_busy), FAKE_ECHO_COMMANDS=1 (emit a
// fake_received frame for prompt/steer/follow_up/abort commands).

type Json = Record<string, unknown>;

const argv = process.argv.slice(2);
let sessionId = "fake-session";
for (let i = 0; i < argv.length; i++) {
	if (argv[i] === "--session-id" && argv[i + 1] !== undefined) sessionId = argv[i + 1] as string;
}

const MAX_FRAME = Number(process.env.FAKE_MAX_FRAME ?? 1048576);
const DELAY_MS = Number(process.env.FAKE_DELAY_MS ?? 2);
const ECHO_COMMANDS = process.env.FAKE_ECHO_COMMANDS === "1";

let protocolV2 = false;
let chunkSeq = 0;
let msgSeq = 0;
let streaming = false;
let sessionName: string | undefined;
let turnChain: Promise<void> = Promise.resolve();
let failNextRead: unknown;
let stateReads = 0;
let treeReads = 0;
let releaseEntries: (() => void) | undefined;
let heldTicket: unknown;
let hookContext: Json[] | undefined;

const messages: Json[] = process.env.FAKE_HISTORY_JSON ? JSON.parse(process.env.FAKE_HISTORY_JSON) : [];
const beforeClear: Json[] = [];
const historyCount = Number(process.env.FAKE_HISTORY_COUNT ?? 0);
for (let i = 0; i < historyCount; i++) {
	const even = i % 2 === 0;
	messages.push(
		even
			? { role: "user", content: [{ type: "text", text: `history user ${i}` }], attribution: "user", timestamp: 1000 + i }
			: { role: "assistant", content: [{ type: "text", text: `history assistant ${i}` }], stopReason: "stop", timestamp: 1000 + i },
	);
}

function durableHistory(): Json[] {
	const entries = [...beforeClear];
	for (const message of messages) {
		const id = `e${entries.length + 1}`;
		const parentId = entries.at(-1)?.id ?? null;
		if (message.role === "custom") {
			const { role: _, ...custom } = message;
			entries.push({ ...custom, type: "custom_message", id, parentId, timestamp: new Date(Number(message.timestamp)).toISOString() });
		} else entries.push({ type: "message", id, parentId, message });
	}
	return entries;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function out(frame: Json): void {
	const line = JSON.stringify(frame);
	const bytes = Buffer.byteLength(line, "utf8") + 1;
	if (protocolV2 && bytes > MAX_FRAME) {
		const buf = Buffer.from(line, "utf8");
		const chunkId = `fake-${++chunkSeq}`;
		const pieceSize = Math.max(1, Math.floor(MAX_FRAME / 2));
		const count = Math.ceil(buf.byteLength / pieceSize);
		for (let index = 0; index < count; index++) {
			const data = buf.subarray(index * pieceSize, (index + 1) * pieceSize).toString("base64");
			process.stdout.write(`${JSON.stringify({ type: "rpc_chunk", chunkId, index, count, byteLength: buf.byteLength, data })}\n`);
		}
		return;
	}
	process.stdout.write(`${line}\n`);
}

function respond(cmd: Json, data?: Json): void {
	const frame: Json = { type: "response", command: cmd.type, success: true };
	if (cmd.id !== undefined) frame.id = cmd.id;
	if (data !== undefined) frame.data = data;
	out(frame);
}

function respondError(cmd: Json, error: string, code?: string): void {
	const frame: Json = { type: "response", command: cmd.type, success: false, error };
	if (cmd.id !== undefined) frame.id = cmd.id;
	if (code !== undefined) frame.code = code;
	out(frame);
}

function stateData(): Json {
	return {
		model: { provider: "fake", id: "fake-model-1", name: "Fake Model" },
		thinkingLevel: "low",
		configuredThinkingLevel: "low",
		thinkingLevels: ["off", "low", "high"],
		isStreaming: streaming,
		isCompacting: false,
		isSettled: !streaming,
		hasPendingAsyncWork: false,
		sessionId,
		sessionFile: `/tmp/fake-omp/${sessionId}.jsonl`,
		...(sessionName !== undefined ? { sessionName } : {}),
		messageCount: messages.length,
		queuedMessages: { steering: [], followUp: [] },
		systemPrompt: ["x".repeat(500)],
		dumpTools: [{ name: "bash", description: "run bash", parameters: {} }],
		contextUsage: { tokens: 1234, contextWindow: 100000, percent: 1.2 },
		goal: null,
		tokensPerSecond: null,
	};
}

// -- pending inbound waits ----------------------------------------------------

const pendingUiWaits = new Map<string, (response: Json) => void>();
const pendingHostWaits = new Map<string, (result: Json) => void>();
let uiSeq = 0;
let hostSeq = 0;

// -- scripted turns -------------------------------------------------------------

function commitMessage(message: Json): void {
	const messageId = `m${++msgSeq}`;
	out({ type: "message_start", message, messageId });
	out({ type: "message_end", message, messageId, ...(process.env.FAKE_LIVE_ENTRY_ID ? { entryId: `e${beforeClear.length + messages.length + 1}` } : {}) });
	messages.push(message);
}

async function streamAssistantText(text: string): Promise<string> {
	const messageId = `m${++msgSeq}`;
	out({ type: "message_start", message: { role: "assistant", content: [] }, messageId });
	out({
		type: "message_update",
		messageId,
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_start", contentIndex: 0, block: { type: "text", text: "" } },
	});
	const pieces = text.match(/.{1,8}/gs) ?? [];
	for (const piece of pieces) {
		await sleep(DELAY_MS);
		out({
			type: "message_update",
			messageId,
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: piece },
		});
	}
	out({
		type: "message_update",
		messageId,
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_end", contentIndex: 0, content: text, block: { type: "text", text } },
	});
	const full: Json = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.now() };
	out({ type: "message_end", message: full, messageId });
	messages.push(full);
	return messageId;
}

async function runTurn(cmd: Json, text: string): Promise<void> {
	streaming = true;
	out({ type: "agent_start" });
	out({ type: "turn_start" });
	const skill = text.startsWith("/skill:review");
	const content = [{ type: "text", text: skill ? "Expanded skill instructions" : text }, ...(Array.isArray(cmd.images) ? cmd.images : [])];
	commitMessage({ ...(skill ? { role: "custom", customType: "skill-prompt", details: { prompt: text } } : { role: "user" }), content, attribution: "user", timestamp: Number(process.env.FAKE_PROMPT_TIMESTAMP ?? Date.now()) });

	if (text.startsWith("TOOL")) {
		const toolCallId = `tc${msgSeq + 1}`;
		commitMessage({ role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "echo hi" } }], stopReason: "toolUse" });
		out({ type: "tool_execution_start", toolCallId, toolName: "bash", args: { command: "echo hi" } });
		await sleep(DELAY_MS);
		out({ type: "tool_execution_update", toolCallId, toolName: "bash", args: { command: "echo hi" }, partialResult: { content: [{ type: "text", text: "hi" }] } });
		await sleep(DELAY_MS);
		out({ type: "tool_execution_end", toolCallId, toolName: "bash", result: { content: [{ type: "text", text: "hi\n" }], details: {} } });
		commitMessage({ role: "toolResult", toolCallId, toolName: "bash", content: [{ type: "text", text: "hi\n" }], isError: false });
		await streamAssistantText("tool done");
	} else if (text.startsWith("HOST")) {
		const toolCallId = `tc${msgSeq + 1}`;
		const hostId = `host_${++hostSeq}`;
		const args = { html: "<h1>hi</h1>", title: "Hi" };
		commitMessage({ role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: "canvas_show", arguments: args }], stopReason: "toolUse" });
		out({ type: "tool_execution_start", toolCallId, toolName: "canvas_show", args });
		const { promise, resolve } = Promise.withResolvers<Json>();
		pendingHostWaits.set(hostId, resolve);
		out({ type: "host_tool_call", id: hostId, toolCallId, toolName: "canvas_show", arguments: args });
		const hostResult = await promise;
		out({ type: "tool_execution_end", toolCallId, toolName: "canvas_show", result: hostResult.result ?? {}, isError: hostResult.isError === true });
		commitMessage({ role: "toolResult", toolCallId, toolName: "canvas_show", content: (hostResult.result as Json | undefined)?.content ?? [], isError: hostResult.isError === true });
		await streamAssistantText("host done");
	} else if (text.startsWith("UI")) {
		const method = text.includes("form") ? "form" : "confirm";
		const uiId = `ui_${++uiSeq}`;
		const { promise, resolve } = Promise.withResolvers<Json>();
		pendingUiWaits.set(uiId, resolve);
		if (method === "form") {
			out({ type: "extension_ui_request", id: uiId, method, html: '<form><label><input type="radio" name="go" value="yes" checked> Yes</label></form>' });
		} else {
			out({ type: "extension_ui_request", id: uiId, method, title: "Continue?", message: "Proceed with the plan?" });
		}
		const answer = await promise;
		await streamAssistantText(`ui answered: ${JSON.stringify(answer.confirmed ?? answer.data ?? answer.cancelled ?? null)}`);
	} else if (text.startsWith("BIG")) {
		const n = Number(text.split(/\s+/)[1] ?? 4096);
		await streamAssistantText("B".repeat(n));
	} else {
		const say = text.startsWith("SAY ") ? text.slice(4) : `echo: ${text}`;
		await streamAssistantText(say);
	}

	out({ type: "turn_end" });
	out({ type: "agent_end", messages: [], isTerminal: true, yielded: true });
	streaming = false;
	const promptResult: Json = { type: "prompt_result", agentInvoked: true, status: "completed", sessionSettled: true };
	if (cmd.id !== undefined) promptResult.id = cmd.id;
	out(promptResult);
	out({ type: "session_settled" });
}

// -- command dispatch -------------------------------------------------------------

function handleCommand(cmd: Json): void {
	if (failNextRead && cmd.type === failNextRead) {
		failNextRead = undefined;
		respondError(cmd, "Injected read failure after native commit");
		return;
	}
	switch (cmd.type) {
		case "negotiate_protocol":
			protocolV2 = true;
			respond(cmd, { protocolVersion: 2 });
			return;
		case "set_event_filter":
			respond(cmd, { events: cmd.events ?? null, messageUpdates: cmd.messageUpdates ?? "full" });
			return;
		case "set_ask_dialog":
			respond(cmd, { enabled: cmd.enabled });
			return;
		case "set_subagent_subscription":
			respond(cmd, { level: cmd.level });
			return;
		case "set_host_tools": {
			const tools = Array.isArray(cmd.tools) ? cmd.tools : [];
			respond(cmd, { toolNames: tools.map(t => (t as Json).name) });
			return;
		}
		case "clear_context": {
			const droppedCount = messages.length;
			const entries = durableHistory();
			beforeClear.push(...entries.slice(beforeClear.length), { type: "reset_boundary", id: `r${entries.length + 1}`, parentId: entries.at(-1)?.id ?? null });
			messages.length = 0;
			respond(cmd, { droppedCount });
			return;
		}
		case "get_state":
			if (++stateReads === 2 && process.env.FAKE_EXTERNAL_SWITCH) sessionId = crypto.randomUUID();
			respond(cmd, stateData());
			return;
		case "get_available_commands":
			respond(cmd, { commands: [
				{ name: "model", aliases: ["models"], source: "builtin", description: "Switch model" },
				{ name: "branch:custom", source: "extension" }, { name: "skill:review", source: "skill" },
				...(process.env.FAKE_REGISTERED_REWIND ? [{ name: "rewind", source: "extension" }] : []),
			] });
			return;
		case "get_subagents":
			respond(cmd, { subagents: [] });
			return;
		case "get_entries": {
			const entries = durableHistory();
			let leafId = entries.at(-1)?.id ?? null;
			entries.push({ type: "message", id: "sibling", parentId: null, message: { role: "assistant", content: "inactive" } });
			if (++treeReads > 1 && process.env.FAKE_MOVE_LEAF) {
				if (process.env.FAKE_MOVE_LEAF === "reset") entries.push({ type: "reset_boundary", id: "reset", parentId: leafId });
				leafId = process.env.FAKE_MOVE_LEAF;
			}
			if (process.env.FAKE_ENTRIES_GATE) {
				releaseEntries = () => respond(cmd, { entries, leafId });
				out({ type: "fake_entries_waiting" });
			} else respond(cmd, { entries, leafId });
			return;
		}
		case "branch":
		case "fork": {
			const index = messages.findIndex((_, i) => `e${beforeClear.length + i + 1}` === cmd.entryId);
			const selected = messages[index];
			if (!selected || (cmd.type === "branch" && selected.role !== "user" && selected.role !== "custom") || (cmd.type === "fork" && selected.role === "custom")) {
				respondError(cmd, "Invalid target"); return;
			}
			const finish = (answer?: Json) => {
				if (answer && !answer.confirmed) { respond(cmd, { cancelled: true }); return; }
				if (process.env.FAKE_BRANCH_CONTEXT === "unchanged") hookContext = [...messages];
				if (process.env.FAKE_BRANCH_CONTEXT === "retained_suffix") hookContext = [...messages.slice(0, index), ...messages.slice(index + 1)];
				if (process.env.FAKE_BRANCH_CONTEXT === "new_notice") hookContext = [...messages.slice(0, index), { role: "custom", content: "Independent branch notice", timestamp: Date.now() }];
				messages.length = index + (cmd.type === "fork" ? 1 : 0);
				sessionId = crypto.randomUUID();
				if (process.env.FAKE_REWIND_DISCONNECT) process.exit(3);
				if (process.env.FAKE_AFTER_REWIND_FAIL === "branch") { respondError(cmd, "Post-switch branch hook failed"); return; }
				failNextRead = process.env.FAKE_AFTER_REWIND_FAIL;
				const text = (selected.details as Json | undefined)?.prompt ?? (Array.isArray(selected.content) ? selected.content.filter(b => b.type === "text").map(b => b.text).join("") : selected.content);
				respond(cmd, cmd.type === "branch" ? { cancelled: false, text } : { cancelled: false });
			};
			if (process.env.FAKE_REWIND_CONFIRM) {
				const id = `ui_${++uiSeq}`;
				pendingUiWaits.set(id, finish);
				out({ type: "extension_ui_request", id, method: "confirm", title: "Rewind?", message: "Allow the transition?" });
			} else finish();
			return;
		}
		case "get_messages_page": {
			if (process.env.FAKE_PAGE_FAIL === "busy") {
				respondError(cmd, "Session is busy", "session_busy");
				return;
			}
			const limit = typeof cmd.limit === "number" ? cmd.limit : 100;
			const offset = typeof cmd.cursor === "string" ? Number(cmd.cursor) : 0;
			const live = hookContext ?? messages;
			const page = live.slice(offset, offset + limit);
			const data: Json = { messages: page, totalMessages: live.length };
			if (offset + limit < live.length) data.nextCursor = String(offset + limit);
			respond(cmd, data);
			return;
		}
		case "get_messages":
			respond(cmd, { messages: hookContext ?? messages });
			return;
		case "set_session_name":
			sessionName = typeof cmd.name === "string" ? cmd.name : sessionName;
			respond(cmd, {});
			return;
		case "set_model":
			respond(cmd, { provider: cmd.provider, id: cmd.modelId });
			return;
		case "set_thinking_level":
			respond(cmd, { level: cmd.level });
			return;
		case "get_model_picker":
			respond(cmd, { rows: [{ provider: "fake", id: "fake-model-1" }], recent: 0, total: 1 });
			return;
		case "compact":
			respond(cmd, { summary: "compacted" });
			return;
		case "abort":
			if (heldTicket) { out({ type: "prompt_result", id: heldTicket, agentInvoked: false, status: "aborted" }); heldTicket = undefined; }
			releaseEntries?.();
			releaseEntries = undefined;
			if (ECHO_COMMANDS) out({ type: "fake_received", command: cmd });
			respond(cmd, {});
			return;
		case "steer":
		case "follow_up":
			if (ECHO_COMMANDS) out({ type: "fake_received", command: cmd });
			respond(cmd, {});
			return;
		case "remove_queued_message":
			respond(cmd, { removed: false });
			return;
		case "promote_queued_message":
			respond(cmd, { promoted: false });
			return;
		case "prompt": {
			const text = typeof cmd.message === "string" ? cmd.message : "";
			if (text === "CRASH") process.exit(3);
			if (text === "NEVER") return; // never answered: timeout tests
			if (ECHO_COMMANDS) out({ type: "fake_received", sessionId, command: cmd });
			if (text === "GATE_INPUT") {
				pendingUiWaits.set("admission", () => {
					respond(cmd, {});
					turnChain = turnChain.then(() => runTurn(cmd, text));
				});
				out({ type: "extension_ui_request", id: "admission", method: "confirm", title: "Input hook", message: "Admit?" });
				return;
			}
			respond(cmd, {});
			if (text === "HOLD_TICKET") {
				heldTicket = cmd.id;
				out({ type: "prompt_result", id: "other-rejected-ticket", agentInvoked: false, status: "failed" });
				return;
			}
			turnChain = turnChain.then(() => runTurn(cmd, text));
			return;
		}
		case "never_respond":
			return; // intentionally silent
		default:
			respondError(cmd, `Unknown command: ${String(cmd.type)}`);
	}
}

function handleLine(line: string): void {
	if (!line.trim()) return;
	let frame: Json;
	try {
		frame = JSON.parse(line) as Json;
	} catch {
		out({ type: "response", command: "parse", success: false, error: "Malformed JSON" });
		return;
	}
	if (frame.type === "extension_ui_response") {
		const id = String(frame.id ?? "");
		const resolve = pendingUiWaits.get(id);
		pendingUiWaits.delete(id);
		resolve?.(frame);
		return;
	}
	if (frame.type === "host_tool_result") {
		const id = String(frame.id ?? "");
		const resolve = pendingHostWaits.get(id);
		pendingHostWaits.delete(id);
		resolve?.(frame);
		return;
	}
	if (frame.type === "host_tool_update") return;
	if (startupGate) { startupGate.push(frame); return; }
	handleCommand(frame);
}

let startupGate: Json[] | null = process.env.FAKE_STARTUP_DIALOG ? [] : null;
out({
	type: "ready",
	protocolVersion: 1,
	supportedProtocolVersions: [1, 2],
	maxFrameBytes: MAX_FRAME,
	maxReassembledFrameBytes: Number(process.env.FAKE_MAX_REASSEMBLED ?? 67108864),
	supportsBashExcludeFromContext: true,
});
if (startupGate) {
	pendingUiWaits.set("startup", () => {
		const queued = startupGate!;
		startupGate = null;
		for (const cmd of queued) handleCommand(cmd);
	});
	out({ type: "extension_ui_request", method: "confirm", id: "startup", title: "Startup hook" });
}

let stdinTail = "";
for await (const chunk of process.stdin) {
	stdinTail += Buffer.from(chunk).toString("utf8");
	const lines = stdinTail.split("\n");
	stdinTail = lines.pop() ?? "";
	for (const line of lines) handleLine(line);
}
// stdin EOF: drain scripted work, then exit 0 like omp.
await turnChain;
process.exit(0);

export {};
