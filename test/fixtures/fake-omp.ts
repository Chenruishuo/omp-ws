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
// fake_received frame for navigate_tree/prompt/steer/follow_up/abort commands).

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

type Json = Record<string, unknown>;
type Entry = Json & { id: string; parentId: string | null };

const argv = process.argv.slice(2);
// Optional project-scoped store: starting in the wrong cwd cannot see the old tree.
const store = process.env.FAKE_SESSION_STORE;
function savedFile(root: string, cwd: string, id: string): string {
	return join(root, encodeURIComponent(cwd), `fixture_${id}.jsonl`);
}
if (argv[0] === "session" && argv[1] === "lease") {
	console.log(JSON.stringify({ held: process.env.FAKE_LEASE_HELD ? argv.slice(4) : [], unknown: [] }));
	process.exit(0);
}
if (store && argv[0] === "session") {
	const [, action, source, dest, cwd] = argv;
	if (action === "pack" && source && dest) {
		copyFileSync(source, dest);
	} else if (action === "unpack" && source && dest === "--cwd" && cwd) {
		const tree = JSON.parse(readFileSync(source, "utf8"));
		const path = savedFile(store, cwd, tree.id);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ ...tree, cwd }));
		unlinkSync(savedFile(store, tree.cwd, tree.id));
		console.log(path);
	} else process.exit(1);
	process.exit(0);
}
if (process.env.FAKE_BAD_PROJECT === process.cwd()) process.exit(3);
let sessionId = "fake-session";
let noSession = false;
for (let i = 0; i < argv.length; i++) {
	if (argv[i] === "--session-id" && argv[i + 1] !== undefined) sessionId = argv[i + 1] as string;
	if (argv[i] === "--no-session") noSession = true;
}
if (noSession) sessionId = crypto.randomUUID();
let spawnNumber = 1;
if (process.env.FAKE_SPAWN_LOG) {
	appendFileSync(process.env.FAKE_SPAWN_LOG, `${process.pid}\n`);
	spawnNumber = readFileSync(process.env.FAKE_SPAWN_LOG, "utf8").trim().split("\n").length;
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
let releaseRunning: ((behavior: string) => void) | undefined;
let failNextRead: unknown;
let stateReads = 0;
let treeReads = 0;
let releaseEntries: (() => void) | undefined;
let heldTicket: unknown;
let delayHistory = false;
let releaseHistory: (() => void) | undefined;
const btwRecords: Json[] = [];
let btwSeq = 0;
let activeBtw: { id: string; cancel: () => void } | null = null;

let messages: Json[] = process.env.FAKE_HISTORY_JSON ? JSON.parse(process.env.FAKE_HISTORY_JSON) : [];
const shake = process.env.FAKE_SHAKE ? JSON.parse(process.env.FAKE_SHAKE) as { at: number; ops: [Json] } : undefined;
const entries = new Map<string, Entry>();
let leafId: string | null = null;
const treeFile = store ? savedFile(store, process.cwd(), sessionId) : process.env.FAKE_PERSIST_TREE ? join(process.cwd(), `${sessionId}.fake-tree.json`) : undefined;
if (store && treeFile) mkdirSync(dirname(treeFile), { recursive: true });
const historyCount = Number(process.env.FAKE_HISTORY_COUNT ?? 0);
for (let i = 0; i < historyCount; i++) {
	const even = i % 2 === 0;
	messages.push(
		even
			? { role: "user", content: [{ type: "text", text: `history user ${i}` }], attribution: "user", timestamp: 1000 + i }
			: { role: "assistant", content: [{ type: "text", text: `history assistant ${i}` }], stopReason: "stop", timestamp: 1000 + i },
	);
}

function appendEntry(fields: Json): string {
	const id = `e${entries.size + 1}`;
	entries.set(id, { ...fields, id, parentId: leafId });
	leafId = id;
	return id;
}

function saveMessage(message: Json): string {
	if (message.role !== "custom") return appendEntry({ type: "message", message });
	const { role: _, ...custom } = message;
	return appendEntry({ ...custom, type: "custom_message", timestamp: new Date(Number(message.timestamp)).toISOString() });
}

function branchMessages(): Json[] {
	const result: Json[] = [];
	let compaction: Entry | undefined;
	for (let id: string | null = leafId; id !== null;) {
		const entry: Entry = entries.get(id)!;
		if (entry.type === "reset_boundary") break;
		if (entry.type === "compaction" && !compaction) {
			compaction = entry;
			if (entry.firstKeptEntryId === "") break;
		}
		if (entry.type === "message") {
			const message = entry.message as Json;
			const interrupted = message.stopReason === "error" || message.stopReason === "aborted";
			if (!(message.role === "assistant" && interrupted && Array.isArray(message.content) && !message.content.length)) result.push(message);
		}
		if (entry.type === "custom_message") {
			const { type: _, id: _id, parentId: _parentId, ...custom } = entry;
			result.push({ ...custom, role: "custom", timestamp: Date.parse(String(entry.timestamp)) });
		}
		if (entry.id === compaction?.firstKeptEntryId) break;
		id = entry.parentId;
	}
	if (compaction) result.push({ role: "compactionSummary", summary: compaction.summary });
	return result.reverse();
}

function persistTree(): void {
	if (treeFile) writeFileSync(treeFile, JSON.stringify({ type: "session", id: sessionId, cwd: process.cwd(), sessionId, entries: [...entries.values()], leafId }));
}

if (treeFile && existsSync(treeFile)) {
	const saved = JSON.parse(readFileSync(treeFile, "utf8")) as { entries: Entry[]; leafId: string | null };
	for (const entry of saved.entries) entries.set(entry.id, entry);
	leafId = saved.leafId;
	messages = branchMessages();
} else {
	for (const message of messages) {
		saveMessage(message);
		if (entries.size === 1 && process.env.FAKE_SUMMARIZE_ROOT) {
			appendEntry({ type: "compaction", firstKeptEntryId: process.env.FAKE_SUMMARIZE_ROOT === "keep" ? leafId : "", summary: "First window" });
		}
	}
	if (process.env.FAKE_FIRST_KEPT) {
		appendEntry({ type: "compaction", firstKeptEntryId: process.env.FAKE_FIRST_KEPT, summary: "Earlier conversation" });
		messages = branchMessages();
	}
	if (shake) {
		// A background shake records the delta without replacing the rows already on screen.
		const parent = leafId;
		appendEntry({ type: "custom", customType: "shake-delta-v1", data: shake });
		if (process.env.FAKE_TREE_CONTEXT === "sibling_delta") leafId = parent;
		for (const message of [
			{ role: "assistant", stopReason: "aborted", content: [], timestamp: shake.at + 1 },
			{ role: "user", content: "edit me", timestamp: shake.at + 2 },
			{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "old reply" }], timestamp: shake.at + 3 },
		]) {
			saveMessage(message);
			messages.push(message);
		}
	}
	if (process.env.FAKE_TREE_CONTEXT === "old_notice") {
		const active = leafId;
		leafId = "e2";
		saveMessage({ role: "custom", content: "Earlier tree notice", timestamp: 42 });
		leafId = active; // The canonical append cursor is an inactive sibling, not the active leaf.
	}
	persistTree();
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
		isSettled: process.env.FAKE_NATIVE_BUSY === "1" ? false : !streaming,
		hasPendingAsyncWork: process.env.FAKE_NATIVE_BUSY === "1",
		sessionId,
		...(noSession ? {} : { sessionFile: process.env.FAKE_EXTERNAL_FILE && stateReads >= 2 ? `/tmp/fake-omp/copied/${sessionId}.jsonl` : treeFile ?? `/tmp/fake-omp/${sessionId}.jsonl` }),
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
	const entryId = saveMessage(message);
	persistTree();
	out({ type: "message_end", message, messageId, ...(process.env.FAKE_LIVE_ENTRY_ID ? { entryId } : {}) });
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
	saveMessage(full);
	persistTree();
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

	if (text === "HOLD_FOR_NEXT_PROMPT") {
		const gate = Promise.withResolvers<string>();
		releaseRunning = gate.resolve;
		await streamAssistantText(`first turn; second admitted as ${await gate.promise}`);
	} else if (text.startsWith("TOOL")) {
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
	} else if (text === "UI checkbox") {
		const checked = new Set<string>();
		const options = ["alpha", "beta", "Done"];
		while (true) {
			const id = `ui_${++uiSeq}`;
			const answer = Promise.withResolvers<Json>();
			pendingUiWaits.set(id, answer.resolve);
			out({ type: "extension_ui_request", method: "select", selectionMarker: "checkbox", title: "Choose items", id, options, markableCount: 2, checkedIndices: [...checked].map(x => options.indexOf(x)) });
			const { value } = await answer.promise;
			if (typeof value !== "string" || value === "Done") break;
			if (!checked.delete(value)) checked.add(value);
		}
		await streamAssistantText(`checked: ${[...checked].join(", ")}`);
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
			appendEntry({ type: "reset_boundary" });
			persistTree();
			messages.length = 0;
			respond(cmd, { droppedCount });
			return;
		}
		case "get_state":
			++stateReads;
			if (process.env.FAKE_CRASH_ON_STATE_READ && stateReads === Number(process.env.FAKE_CRASH_ON_STATE_READ) && spawnNumber === 1) process.exit(3);
			if (stateReads === 2 && process.env.FAKE_EXTERNAL_SWITCH) sessionId = crypto.randomUUID();
			respond(cmd, stateData());
			return;
		case "get_available_commands":
			if (process.env.FAKE_PARTIAL_STARTUP_FAIL && spawnNumber === 1) {
				out({ type: "agent_start" });
				respondError(cmd, "partial startup failure");
				return;
			}
			respond(cmd, { commands: [
				{ name: "model", aliases: ["models"], source: "builtin", description: "Switch model" },
				{ name: "branch:custom", source: "extension" }, { name: "skill:review", source: "skill" },
				{ name: "local-tree", source: "extension" },
				...(process.env.FAKE_REGISTERED_REWIND ? [{ name: "rewind", aliases: ["branch"], source: "extension" }] : []),
			] });
			return;
		case "get_subagents":
			respond(cmd, { subagents: [] });
			return;
		case "get_entries": {
			if (++treeReads === 2 && process.env.FAKE_MOVE_LEAF) {
				if (process.env.FAKE_MOVE_LEAF === "reset") appendEntry({ type: "reset_boundary" });
				else {
					leafId = process.env.FAKE_MOVE_LEAF === "shared" ? "e1" : null;
					saveMessage({ role: "assistant", content: "another path" });
				}
				messages = branchMessages();
			}
			if (treeReads === 2 && process.env.FAKE_DROP_IMAGES) {
				for (const m of messages) if (Array.isArray(m.content)) m.content = m.content.filter(b => b.type !== "image");
			}
			if (typeof cmd.since === "string" && treeReads === Number(process.env.FAKE_FORGET_CURSOR_AT)) {
				const removed = entries.get(cmd.since)!;
				for (const e of entries.values()) if (e.parentId === removed.id) e.parentId = removed.parentId;
				entries.delete(removed.id);
				if (leafId === removed.id) leafId = removed.parentId;
				messages = branchMessages();
			}
			const all = [...entries.values()];
			const start = cmd.since === undefined ? 0 : all.findIndex(e => e.id === cmd.since) + 1;
			if (cmd.since !== undefined && !start) { respondError(cmd, "Unknown entries cursor", "unknown_since"); return; }
			const data = { entries: start ? all.slice(start) : all, leafId };
			if (process.env.FAKE_ENTRIES_GATE) {
				releaseEntries = () => respond(cmd, data);
				out({ type: "fake_entries_waiting" });
			} else respond(cmd, data);
			return;
		}
		case "navigate_tree": {
			if (ECHO_COMMANDS) out({ type: "fake_received", command: cmd });
			if (cmd.summarize !== false) { respondError(cmd, "Edit must select No summary"); return; }
			const target = entries.get(String(cmd.entryId));
			if (!target) { respondError(cmd, "Entry not found", "entry_not_found"); return; }
			if (process.env.FAKE_TREE_BUSY) { respondError(cmd, "Native maintenance running", "session_busy"); return; }
			if (target.id === leafId && target.type === "custom_message") { respond(cmd, { cancelled: false }); return; }
			const selected: Json = target.type === "custom_message" ? { ...target, role: "custom" } : target.message as Json;
			if (!selected || (selected.role !== "user" && selected.role !== "custom")) {
				respondError(cmd, "Invalid target"); return;
			}
			const finish = (answer?: Json) => {
				if (answer && !answer.confirmed) { respond(cmd, { cancelled: true }); return; }
				const old = messages;
				leafId = target.parentId;
				messages = branchMessages();
				if (shake) {
					// Report the same projection even for a sibling delta: the server must prove its provenance.
					const { toolCallId, replacement } = shake.ops[0];
					const i = messages.findIndex(m => m.role === "toolResult" && m.toolCallId === toolCallId);
					messages[i] = { ...messages[i], content: [{ type: "text", text: replacement }], prunedAt: shake.at };
				}
				switch (process.env.FAKE_TREE_CONTEXT) {
					case "tampered_user":
					case "tampered_assistant":
					case "tampered_toolResult": {
						const role = process.env.FAKE_TREE_CONTEXT.slice("tampered_".length);
						const i = messages.findIndex(m => m.role === role && (role !== "assistant" || m.stopReason === "stop"));
						const text = role === "toolResult" ? "[shaken forged]" : "changed text";
						messages[i] = { ...messages[i], content: typeof messages[i]!.content === "string" ? text : [{ type: "text", text }] };
						break;
					}
					case "abandoned_summary": messages = old.slice(0, 1); break;
					case "unchanged": messages = old; break;
					case "retained_suffix": messages.push(...old.slice(messages.length + 1)); break;
					case "missing_prefix": messages.shift(); break;
					case "missing_reply": messages.pop(); break;
					case "reinject": { // a hook appends an abandoned message (FAKE_REINJECT) as a new entry
						const back = JSON.parse(process.env.FAKE_REINJECT!) as Json;
						saveMessage(back);
						messages.push(back);
						persistTree();
						break;
					}
					case "missing_kept_root": messages.splice(1, 1); break;
					case "wrong_leaf": leafId = target.id; break; // correct live prefix, wrong durable location
					case "old_notice": leafId = [...entries.keys()].at(-1)!; messages = branchMessages(); break;
					case "new_notice": {
						const notice = { role: "custom", content: "Independent tree notice", timestamp: Date.now() };
						saveMessage(notice);
						messages.push(notice);
						persistTree();
						break;
					}
				}
				// A bare native leaf move is in memory until a new entry is appended.
				if (process.env.FAKE_TREE_DISCONNECT) process.exit(3);
				if (process.env.FAKE_AFTER_TREE_FAIL === "navigate_tree") { respondError(cmd, "Post-move tree hook failed"); return; }
				failNextRead = process.env.FAKE_AFTER_TREE_FAIL;
				const editorText = (selected.details as Json | undefined)?.prompt ?? (Array.isArray(selected.content) ? selected.content.filter(b => b.type === "text").map(b => b.text).join("") : selected.content);
				respond(cmd, { cancelled: false, editorText });
			};
			if (process.env.FAKE_TREE_CONFIRM) {
				const id = `ui_${++uiSeq}`;
				pendingUiWaits.set(id, finish);
				out({ type: "extension_ui_request", id, method: "confirm", title: "Navigate tree?", message: "Allow the transition?" });
			} else finish();
			return;
		}
		case "get_messages_page": {
			if (process.env.FAKE_PAGE_FAIL === "crash_second" && spawnNumber === 2) process.exit(3);
			if (process.env.FAKE_PAGE_FAIL === "busy") {
				respondError(cmd, "Session is busy", "session_busy");
				return;
			}
			const limit = typeof cmd.limit === "number" ? cmd.limit : 100;
			const offset = typeof cmd.cursor === "string" ? Number(cmd.cursor) : 0;
			if (process.env.FAKE_PAGE_FAIL === "stale" && offset) {
				messages = [{ role: "user", content: "Fresh snapshot" }];
				respondError(cmd, "Snapshot changed", "stale_cursor");
				return;
			}
			const page = messages.slice(offset, offset + limit);
			const data: Json = { messages: page, totalMessages: messages.length };
			if (offset + limit < messages.length) data.nextCursor = String(offset + limit);
			if (delayHistory) {
				delayHistory = false;
				releaseHistory = () => respond(cmd, data);
				out({ type: "fake_history_waiting" });
			} else respond(cmd, data);
			return;
		}
		case "get_messages": {
			const data = { messages: messages.slice() };
			if (Buffer.byteLength(JSON.stringify(data)) > Number(process.env.FAKE_MAX_REASSEMBLED ?? Infinity)) {
				respondError(cmd, "RPC response exceeded the transport limit");
			} else if (delayHistory) {
				delayHistory = false;
				releaseHistory = () => respond(cmd, data);
				out({ type: "fake_history_waiting" });
			} else respond(cmd, data);
			return;
		}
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
		case "compact": {
			// Native compaction: a summary stands in for everything before the last user request. The live
			// context changes, the rows a client already shows do not (no history frame).
			out({ type: "manual_compaction_start" });
			let kept = "";
			for (let id: string | null = leafId; id !== null && !kept;) {
				const entry: Entry = entries.get(id)!;
				if (entry.type === "message" && (entry.message as Json).role === "user") kept = entry.id;
				id = entry.parentId;
			}
			appendEntry({ type: "compaction", firstKeptEntryId: kept, summary: "compacted" });
			messages = branchMessages();
			persistTree();
			out({ type: "manual_compaction_end", result: { summary: "compacted" }, aborted: false });
			respond(cmd, { summary: "compacted" });
			return;
		}
		case "abort":
		case "abort_and_restore_queue":
			if (heldTicket) { out({ type: "prompt_result", id: heldTicket, agentInvoked: false, status: "aborted" }); heldTicket = undefined; }
			releaseEntries?.();
			releaseEntries = undefined;
			releaseHistory?.();
			releaseHistory = undefined;
			if (ECHO_COMMANDS) out({ type: "fake_received", command: cmd });
			respond(cmd, cmd.type === "abort_and_restore_queue" ? { steering: [], followUp: [] } : {});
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
			if (releaseRunning) { releaseRunning(String(cmd.streamingBehavior)); releaseRunning = undefined; }
			if (text === "LOSE_ADMISSION") {
				commitMessage({ role: "user", content: text, timestamp: Date.now() });
				process.exit(3);
			}
			if (text === "DELAY_HISTORY_RELOAD") {
				delayHistory = true;
				respond(cmd, { agentInvoked: false });
				return;
			}
			if (text === "/local-tree") {
				respond(cmd, {});
				leafId = null;
				messages = [];
				delayHistory = true;
				pendingUiWaits.set("local-command", () => out({ type: "prompt_result", id: cmd.id, agentInvoked: false, status: "completed" }));
				out({ type: "extension_ui_request", id: "local-command", method: "confirm", title: "Local hook" });
				return;
			}
			if (text === "/local-tree reject") { respondError(cmd, "Native command refused"); return; }
			if (text === "/local-tree forward") {
				leafId = [...entries.keys()].at(-1) ?? null;
				messages = branchMessages();
				respond(cmd, { agentInvoked: false });
				return;
			}
			if (/^\/(models?:|branch:custom |rewind |branch )/.test(text)) {
				respond(cmd, { agentInvoked: false });
				return;
			}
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
		case "get_btw_history":
			respond(cmd, { records: [...btwRecords] });
			return;
		case "btw": {
			if (activeBtw) { respondError(cmd, "A /btw question is already running", "btw_busy"); return; }
			const question = String(cmd.question ?? "");
			const now = Date.now();
			let rec: Json;
			let turn: Json;
			if (typeof cmd.recordId === "string") {
				const existing = btwRecords.find(r => r.id === cmd.recordId);
				if (!existing) { respondError(cmd, `Unknown btw record: ${cmd.recordId}`, "btw_not_found"); return; }
				const followUps = Array.isArray(existing.followUps) ? existing.followUps as Json[] : [];
				turn = { question, answer: "", status: "running", createdAt: now, updatedAt: now };
				followUps.push(turn);
				existing.followUps = followUps;
				rec = existing;
			} else {
				rec = { id: `btw-${++btwSeq}`, leafId, question, answer: "", status: "running", createdAt: now, updatedAt: now };
				turn = rec;
				btwRecords.unshift(rec);
			}
			out({ type: "btw_record", record: structuredClone(rec) });
			respond(cmd, { record: structuredClone(rec) });
			let cancelled = false;
			const hold = question === "HOLD_BTW";
			const recId = String(rec.id);
			const finish = (status: string, answerText?: string) => {
				if (activeBtw?.id === recId) activeBtw = null;
				if (answerText !== undefined) turn.answer = answerText;
				turn.status = status;
				turn.updatedAt = Date.now();
				out({ type: "btw_record", record: structuredClone(rec) });
			};
			const cancelFn = () => {
				if (cancelled) return;
				cancelled = true;
				finish("cancelled");
			};
			activeBtw = { id: recId, cancel: cancelFn };
			if (!hold) {
				void (async () => {
					const pieces = [`Answer to: `, question];
					for (const piece of pieces) {
						await sleep(Math.max(DELAY_MS, 5));
						if (cancelled) return;
						turn.answer = `${String(turn.answer)}${piece}`;
						turn.updatedAt = Date.now();
						out({ type: "btw_delta", recordId: rec.id, delta: piece });
					}
					if (!cancelled) finish("complete");
				})();
			}
			return;
		}
		case "btw_cancel": {
			if (!activeBtw) { respond(cmd, { cancelled: false }); return; }
			if (typeof cmd.recordId === "string" && cmd.recordId !== activeBtw.id) {
				respond(cmd, { cancelled: false });
				return;
			}
			activeBtw.cancel();
			respond(cmd, { cancelled: true });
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
if (process.env.FAKE_EXIT_DELAY_MS) await sleep(Number(process.env.FAKE_EXIT_DELAY_MS));
if (process.env.FAKE_EOF_WARN && spawnNumber === 1) {
	out({ type: "error", source: "session-persistence", message: process.env.FAKE_EOF_WARN });
}
if (process.env.FAKE_EOF_FAIL) {
	out({ type: "error", source: "session-persistence", message: process.env.FAKE_EOF_FAIL });
	process.exit(1);
}
process.exit(0);
export {};
