// WorkspaceSession: one workspace session = one (lazily spawned) omp child.
// Implements SessionHandle per docs/ARCHITECTURE.md (process model, display
// transcript, status derivation, prompt routing).
import { basename } from "node:path";
import { applyAssistantDelta, isRecord, messageText, slimFrame, slimMessage, type JsonRecord } from "../shared/messages.ts";
import type {
	AgentMessage,
	AssistantDeltaEvent,
	AssistantMessage,
	ClientCommand,
	DisplayMessage,
	MessageEditSource,
	ModelRef,
	OmpFrame,
	ResendResult,
	RunningTool,
	SessionEvent,
	SessionSnapshot,
	SessionStatus,
	SessionSummary,
	SlashCommandInfo,
	SlimState,
	SubagentInfo,
	UiRequest,
} from "../shared/protocol.ts";
import { WorkspaceError, type CommandOrigin, type SessionHandle, type WorkspaceCommandHandler } from "./hub-types.ts";
import { CANVAS_TOOL, type CanvasManager, type CanvasRecord, type SessionCanvas } from "./canvas.ts";
import { displayMessage, isTranscriptPrefix, NativeHistory, staleSelection } from "./native-history.ts";
import { OmpRpcClient, RpcError, type LogFn, type PreparedRequest, type RpcExitInfo } from "./rpc-client.ts";

export const WORKSPACE_SYSTEM_PROMPT = [
	"You are running inside omp-ws, a browser workspace. The user reads your replies",
	"rendered as Markdown (GFM, KaTeX math with `$…$`/`$$…$$`, highlighted code).",
	"Link local files so they open in the workspace viewer: `[app.py:42](/abs/path/app.py:42)`,",
	"`[range](/abs/path/app.py#L10-L20)`, cwd-relative paths work too; link diffs as",
	"`[changes](diff:HEAD:path/to/file)` or `[commit](diff:<sha>)`. Embed local images",
	"with `![alt](/abs/path.png)`. Use the `canvas_show` tool for rich HTML output",
	"(dashboards, charts, reports).",
].join("\n");

/** Persisted session entry (state.json `sessions[]`). */
export interface SessionRecord {
	id: string;
	ompSessionId: string;
	/** Legacy branch-copy operation lost the new native ID. Never reopen the old ID implicitly. */
	identityUnconfirmed?: true;
	/** Native ID is known, but the current conversation has not been reloaded. */
	historyPending?: true;
	cwd: string;
	preset?: string;
	model?: string;
	thinkingLevel?: string;
	name?: string;
	/** Preserve requested launch overrides across restarts until the first successful spawn. */
	launchPending?: true;
	createdAt: number;
	lastActivityAt: number;
	lastAssistantAt?: number;
	canvasToken: string;
	canvas?: CanvasRecord;
}

/** Hub-side services a session needs. */
export interface SessionHostHooks {
	ompPath: string;
	canvas: CanvasManager;
	resolveWorkspaceCommand: (name: string) => WorkspaceCommandHandler | undefined;
	/** Record and/or summary changed: hub persists state.json and broadcasts. */
	notifyChanged: () => void;
	/** Extra environment for the omp child (merged over process.env; test seam). */
	env?: Record<string, string>;
	log: LogFn;
}

const SNAPSHOT_TAIL = 200;
const OLDER_PAGE_DEFAULT = 100;
const STATE_REFRESH_DEBOUNCE_MS = 150;
const ANSWERABLE_UI_METHODS: Record<string, true> = { select: true, confirm: true, input: true, editor: true, ask: true, form: true };

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function parseModelString(model: string | undefined): ModelRef | undefined {
	if (!model) return undefined;
	const slash = model.indexOf("/");
	if (slash <= 0) return undefined;
	const provider = model.slice(0, slash);
	let id = model.slice(slash + 1);
	const colon = id.lastIndexOf(":");
	if (colon > 0) id = id.slice(0, colon);
	return { provider, id };
}

function clampTitle(text: string): string {
	const one = text.replace(/\s+/g, " ").trim();
	return one.length > 60 ? `${one.slice(0, 59)}…` : one;
}

type EditCommand = Extract<ClientCommand, { type: "edit_message" | "resend_message" }>;

// Reject unknown wire commands before they can even start a dormant session.
const COMMANDS = {
	prompt: true, abort: true, abort_and_restore_queue: true, remove_queued: true, promote_queued: true,
	ui_response: true, set_model: true, set_thinking: true, model_picker: true, compact: true,
	edit_message: true, resend_message: true, reload_history: true, rename: true, older_messages: true,
	steer_subagent: true, cancel_subagent: true, subagent_messages: true,
} satisfies Record<ClientCommand["type"], true>;

export class WorkspaceSession implements SessionHandle {
	readonly id: string;
	readonly record: SessionRecord;

	private readonly hooks: SessionHostHooks;
	private readonly canvas: SessionCanvas;
	private readonly listeners = new Set<(event: SessionEvent) => void>();

	private client: OmpRpcClient | null = null;
	private phase: "dormant" | "starting" | "ready" | "exited" | "error" = "dormant";
	private startPromise: Promise<void> | null = null;
	/** Apply requested launch overrides only on the first successful start after registration. */
	private fresh: boolean;
	private closed = false;
	private lastError: string | undefined;

	private historyToken = crypto.randomUUID();
	private historyLoad = 0;
	private smallNativeHistory = false;
	private localHistoryCheck: Promise<void> | undefined;
	private extensionCommandId: string | undefined;
	private readonly openedEdits = new Map<string, { row: DisplayMessage; since?: string; sessionFile?: string }>();
	private lastEditLeaf: string | null | undefined;
	private transcript: DisplayMessage[] = [];
	private firstUserText: string | undefined;
	private streaming: { messageId: string; message: AssistantMessage } | null = null;
	private readonly runningTools = new Map<string, RunningTool>();
	private readonly pendingUi = new Map<string, UiRequest>();
	private state: SlimState | null = null;
	private subagents: SubagentInfo[] = [];
	private commands: SlashCommandInfo[] = [];
	private agentActive = false;
	private changingHistory = false;
	private inFlightCommands = 0;
	private readonly admittedPrompts = new Set<string>();
	private compacting = false;
	private feishuLinked = false;
	private stateTimer: Timer | undefined;

	constructor(record: SessionRecord, fresh: boolean, hooks: SessionHostHooks) {
		this.id = record.id;
		this.record = record;
		this.fresh = fresh;
		this.hooks = hooks;
		this.canvas = hooks.canvas.register({
			sessionId: record.id,
			token: record.canvasToken,
			getCwd: () => this.record.cwd,
			record: record.canvas,
			onUpdate: canvas => {
				this.record.canvas = this.canvas.record();
				this.emitEvent({ kind: "canvas", canvas });
				this.hooks.notifyChanged();
			},
		});
	}

	// -- SessionHandle --------------------------------------------------------

	summary(): SessionSummary {
		const state = this.state;
		const queuedMessages = state?.queuedMessages;
		const summary: SessionSummary = {
			id: this.id,
			ompSessionId: this.record.ompSessionId,
			historyToken: this.historyToken,
			title: this.title(),
			cwd: this.record.cwd,
			status: this.deriveStatus(),
			createdAt: this.record.createdAt,
			lastActivityAt: this.record.lastActivityAt,
			pendingUi: this.pendingUi.size,
			queued: (queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0),
		};
		if (this.record.identityUnconfirmed) summary.historyRecovery = "resume";
		else if (this.record.historyPending) summary.historyRecovery = "reload";
		if (this.record.preset !== undefined) summary.preset = this.record.preset;
		const model = state?.model ? { provider: state.model.provider, id: state.model.id } : parseModelString(this.record.model);
		if (model) summary.model = model;
		const thinkingLevel = state?.thinkingLevel ?? this.record.thinkingLevel;
		if (thinkingLevel !== undefined) summary.thinkingLevel = thinkingLevel;
		if (this.lastError !== undefined) summary.error = this.lastError;
		if (this.record.lastAssistantAt !== undefined) summary.lastAssistantAt = this.record.lastAssistantAt;
		const percent = state?.contextUsage?.percent;
		if (typeof percent === "number") summary.contextPercent = percent;
		if (this.feishuLinked) summary.feishuLinked = true;
		return summary;
	}

	async snapshot(): Promise<SessionSnapshot> {
		await this.ensureStarted();
		return this.currentSnapshot();
	}

	currentSnapshot(): SessionSnapshot {
		const tail = this.transcript.slice(-SNAPSHOT_TAIL);
		return {
			summary: this.summary(),
			messages: tail,
			hasMore: this.transcript.length > tail.length,
			streaming: this.streaming ? { messageId: this.streaming.messageId, message: structuredClone(this.streaming.message) } : null,
			runningTools: [...this.runningTools.values()].map(tool => ({ ...tool })),
			pendingUi: [...this.pendingUi.values()],
			state: this.state,
			subagents: this.subagents,
			canvas: this.canvas.info(),
			commands: this.commands,
		};
	}

	subscribe(listener: (event: SessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async command(cmd: ClientCommand, origin?: CommandOrigin): Promise<unknown> {
		try {
			if (!Object.hasOwn(COMMANDS, cmd.type)) throw new WorkspaceError(`Unknown command: ${cmd.type}`, "unknown_command");
			if (this.changingHistory && cmd.type !== "ui_response") throw new WorkspaceError("Conversation history is changing", "session_busy");
			if (this.extensionCommandId && (cmd.type === "resend_message" || cmd.type === "reload_history")) {
				throw new WorkspaceError("A native extension command is still changing or checking the conversation", "session_busy");
			}
			if ((cmd.type === "edit_message" || cmd.type === "resend_message") &&
				(cmd.sourceSessionId !== this.record.ompSessionId || cmd.sourceHistoryToken !== this.historyToken || this.record.historyPending)) throw staleSelection();
			if (this.record.identityUnconfirmed && cmd.type !== "reload_history" && cmd.type !== "ui_response" && cmd.type !== "abort") {
				throw new WorkspaceError("Reload history to identify the current native session before continuing.", "stale_session");
			}
			if (cmd.type === "prompt") {
				this.assertPromptSession(cmd, origin !== undefined);
				if (cmd.expectedSessionId === undefined) {
					const intercepted = this.tryWorkspaceCommand(cmd.text, origin);
					if (intercepted) {
						this.inFlightCommands++;
						try { return await intercepted; } finally { this.inFlightCommands--; }
					}
				}
			}
			if (cmd.type === "older_messages") return this.olderMessages(cmd.before, cmd.limit);
			// session_start hooks may be waiting for this reply before negotiation can finish.
			if (cmd.type === "ui_response" && this.client && !this.closed) return await this.runCommand(cmd);
			await this.ensureStarted();
			if (this.changingHistory) throw new WorkspaceError("Conversation history is changing", "session_busy");
			if (cmd.type === "edit_message" || cmd.type === "resend_message") return await this.runEdit(cmd);
			this.inFlightCommands++;
			try {
				if (cmd.type === "prompt" && cmd.expectedSessionId !== undefined) {
					this.assertPromptSession(cmd);
					const state = await this.readNativeState(this.requireClient());
					if (this.nativeIdentityChanged(state.sessionId, state.sessionFile)) this.applyState(state, { emit: true, allowReload: true });
					// A completed local slash handler may have moved the leaf without changing the native ID.
					while (this.localHistoryCheck) await this.localHistoryCheck;
					this.assertPromptSession(cmd);
					const intercepted = this.tryWorkspaceCommand(cmd.text, origin);
					if (intercepted) return await intercepted;
				}
				return await this.runCommand(cmd);
			}
			finally { this.inFlightCommands--; }
		} catch (err) {
			if (err instanceof WorkspaceError) throw err;
			if (err instanceof RpcError) throw new WorkspaceError(err.message, err.code);
			throw new WorkspaceError(errorMessage(err));
		}
	}

	// -- hub-facing extras ----------------------------------------------------

	publishSummary(summary: SessionSummary): void {
		this.emitEvent({ kind: "summary", summary });
	}

	setFeishuLinked(linked: boolean): void {
		if (this.feishuLinked === linked) return;
		this.feishuLinked = linked;
		this.hooks.notifyChanged();
	}

	/** Stops the omp process and releases watchers; the omp transcript stays on disk. */
	async close(): Promise<void> {
		this.closed = true;
		clearTimeout(this.stateTimer);
		this.canvas.dispose();
		const client = this.client;
		this.client = null;
		if (client) await client.close();
	}

	// -- spawning ---------------------------------------------------------------

	async ensureStarted(): Promise<void> {
		if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
		if (this.phase === "ready" && this.client && !this.client.exited) return;
		if (this.record.identityUnconfirmed) throw new WorkspaceError("Native identity was lost after branching. Resume the saved branch separately.", "stale_session");
		this.startPromise ??= this.spawn().finally(() => {
			this.startPromise = null;
		});
		return this.startPromise;
	}

	private async spawn(): Promise<void> {
		this.phase = "starting";
		this.lastError = undefined;
		this.hooks.notifyChanged();
		const args = ["--mode", "rpc-ui", "--session-id", this.record.ompSessionId, "--cwd", this.record.cwd];
		if (this.fresh) {
			if (this.record.preset !== undefined) args.push("--preset", this.record.preset);
			if (this.record.model !== undefined) args.push("--model", this.record.model);
			if (this.record.thinkingLevel !== undefined) args.push("--thinking", this.record.thinkingLevel);
		}
		args.push("--append-system-prompt", WORKSPACE_SYSTEM_PROMPT);
		const client = new OmpRpcClient({
			ompPath: this.hooks.ompPath,
			args,
			cwd: this.record.cwd,
			log: this.hooks.log,
			...(this.hooks.env ? { env: this.hooks.env } : {}),
		});
		client.registerHostTool(CANVAS_TOOL, async toolArgs => {
			const text = await this.canvas.show(toolArgs);
			return { content: [{ type: "text", text }] };
		});
		client.onFrame(frame => { if (this.client === client) this.handleFrame(frame); });
		client.onExit(info => this.handleExit(client, info));
		this.client = client;
		this.smallNativeHistory = false; // a respawn can open a different durable path
		try {
			await client.start();
			await client.request({ type: "set_event_filter", events: null, messageUpdates: "delta" });
			await client.request({ type: "set_ask_dialog", enabled: true }).catch((err: unknown) => {
				if (!(err instanceof RpcError) || client.exited) throw err;
				this.hooks.log("warn", "omp ask dialog unavailable; using select/editor dialogs");
			});
			await client.request({ type: "set_subagent_subscription", level: "progress" });
			await client.sendHostTools();
			this.applyState(await client.request({ type: "get_state" }), { emit: false, allowReload: false });
			await client.request({ type: "get_available_commands" }, { onData: data => {
				if (isRecord(data) && Array.isArray(data.commands)) {
					this.commands = data.commands.filter((c): c is SlashCommandInfo => isRecord(c) && typeof c.name === "string");
				}
			} });
			const subagentsData = await client.request({ type: "get_subagents" });
			if (isRecord(subagentsData) && Array.isArray(subagentsData.subagents)) {
				this.subagents = subagentsData.subagents.filter((s): s is SubagentInfo => isRecord(s) && typeof s.id === "string");
			}
			await this.loadHistory();
			this.phase = "ready";
			this.fresh = false;
			delete this.record.launchPending;
			this.hooks.notifyChanged();
		} catch (err) {
			const msg = errorMessage(err);
			this.phase = "error";
			this.pendingUi.clear();
			this.emitEvent({ kind: "ui_pending", pendingUi: [] });
			this.lastError = msg;
			this.client = null;
			void client.close();
			this.hooks.notifyChanged();
			this.emitEvent({ kind: "notice", level: "error", message: `Failed to start omp: ${msg}` });
			throw new WorkspaceError(`Failed to start omp: ${msg}`, "spawn_failed");
		}
	}

	private handleExit(client: OmpRpcClient, info: RpcExitInfo): void {
		if (client !== this.client || this.closed) return;
		this.client = null;
		if (this.phase === "starting" || this.phase === "error") return; // spawn() reports this failure
		this.phase = "exited";
		this.admittedPrompts.clear();
		this.extensionCommandId = undefined;
		this.streaming = null;
		this.runningTools.clear();
		this.agentActive = false;
		this.compacting = false;
		if (this.pendingUi.size > 0) {
			this.pendingUi.clear();
			this.emitEvent({ kind: "ui_pending", pendingUi: [] });
		}
		// Even the same file may reopen on a different durable leaf after an exit.
		this.invalidateHistory();
		const tail = info.stderrTail ? `\n${info.stderrTail}` : "";
		this.emitEvent({ kind: "notice", level: "error", message: `omp exited unexpectedly (code ${info.code ?? "?"})${tail}` });
		this.hooks.notifyChanged();
	}

	// -- history ----------------------------------------------------------------

	private async loadHistory(stage?: (rows: DisplayMessage[]) => void, opaqueChange = false): Promise<boolean> {
		const client = this.requireClient();
		let epoch = this.historyToken;
		const load = ++this.historyLoad;
		const current = () => client === this.client && epoch === this.historyToken && load === this.historyLoad;
		let bytes = 0;
		const rows: DisplayMessage[] = [];
		const collect = (messages: unknown[]) => {
			for (const m of messages) if (isRecord(m) && typeof m.role === "string") rows.push(displayMessage(m as AgentMessage, rows.length));
		};
		const install = () => {
			if (!current()) return;
			// Stay within the native page byte budget: a larger monolithic response would often need
			// base64 chunking/spooling, which costs more than the saved local RPC round trips.
			this.smallNativeHistory = bytes <= 768 * 1024;
			if (stage) { stage(rows); return; }
			const rewritten = opaqueChange || (!this.record.historyPending && !isTranscriptPrefix(this.transcript, rows));
			this.installHistory(rows);
			if (rewritten) {
				epoch = this.historyToken = crypto.randomUUID();
				this.subagents = [];
				this.emitEvent({ kind: "reset" });
				this.hooks.notifyChanged();
			} else if (this.record.historyPending) {
				this.finishHistoryRecovery();
				epoch = this.historyToken;
			}
		};
		const readAll = () => client.request({ type: "get_messages" }, { onData: (data, _id, size) => {
			if (!isRecord(data) || !Array.isArray(data.messages)) throw new RpcError("Malformed get_messages response");
			if (!current()) return;
			bytes = size;
			rows.length = 0; // never combine a stale page prefix with a fresh snapshot
			collect(data.messages);
			install();
		} });
		// Unknown/large histories use native byte-budgeted pages. A previously modest snapshot can
		// usually be refreshed in one atomic read. A growth past the negotiated cap still falls back.
		if (!opaqueChange && this.smallNativeHistory && client.protocolVersion === 2) {
			try { await readAll(); return current(); }
			catch (err) {
				if (!current()) return false;
				if (!(err instanceof RpcError) || err.command !== "get_messages" || err.message !== "RPC response exceeded the transport limit") throw err;
				this.smallNativeHistory = false;
			}
		}
		let cursor: string | undefined;
		try {
			do {
				await client.request({ type: "get_messages_page", cursor, limit: 256 }, { onData: (page, _id, size) => {
					if (!isRecord(page) || !Array.isArray(page.messages)) throw new RpcError("Malformed get_messages_page response");
					if (!current()) return;
					bytes += size;
					collect(page.messages);
					cursor = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined;
					if (!cursor) install();
				} });
			} while (cursor && current());
		} catch (err) {
			if (!current()) return false;
			if (!(err instanceof RpcError) || (err.code !== "session_busy" && err.code !== "stale_cursor")) throw err;
			await readAll();
		}
		return current();
	}

	private installHistory(rows: DisplayMessage[]): void {
		this.openedEdits.clear();
		this.lastEditLeaf = undefined;
		this.transcript = rows;
		this.firstUserText = undefined;
		for (const entry of this.transcript) {
			const m = entry.message;
			if (m.role === "user" && (m.attribution === undefined || m.attribution === "user")) {
				const text = messageText(m).trim();
				if (text) {
					this.firstUserText = text;
					break;
				}
			}
		}
	}

	private async reloadHistory(kind: "reset" | "history" = "reset", local?: "observed" | "opaque"): Promise<void> {
		const epoch = this.historyToken;
		try {
			if (await this.loadHistory(undefined, local === "opaque")) this.emitEvent({ kind });
		} catch (err) {
			if (local && epoch === this.historyToken) this.invalidateHistory();
			this.hooks.log("warn", `history reload failed: ${errorMessage(err)}`);
		}
	}

	private checkLocalHistory(requestId?: string, refused = false): Promise<void> {
		const client = this.client;
		// A registered extension can even restore an old descendant whose text looks like an ordinary append.
		const opaque = !refused && requestId !== undefined && requestId === this.extensionCommandId;
		const check = this.reloadHistory("history", opaque ? "opaque" : "observed");
		this.localHistoryCheck = check;
		return check.then(() => {
			if (this.localHistoryCheck === check) this.localHistoryCheck = undefined;
			if (client === this.client && this.extensionCommandId === requestId) this.extensionCommandId = undefined;
		});
	}

	// -- frames -------------------------------------------------------------------

	private handleFrame(frame: OmpFrame): void {
		switch (frame.type) {
			case "message_update":
				this.applyMessageUpdate(frame);
				this.forward(frame);
				return;
			case "message_end":
				this.commitMessage(frame);
				return;
			case "message_start": {
				const message = frame.message;
				const messageId = typeof frame.messageId === "string" ? frame.messageId : "";
				if (messageId && isRecord(message) && message.role === "assistant" && Array.isArray(message.content) && this.streaming?.messageId !== messageId) {
					this.streaming = { messageId, message: structuredClone({ ...message, role: "assistant", content: message.content }) };
				}
				this.forward(frame);
				return;
			}
			case "tool_execution_start": {
				const toolCallId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
				if (toolCallId) {
					this.runningTools.set(toolCallId, {
						toolCallId,
						toolName: typeof frame.toolName === "string" ? frame.toolName : "",
						args: frame.args,
						startedAt: Date.now(),
					});
				}
				this.forward(frame);
				this.hooks.notifyChanged();
				return;
			}
			case "tool_execution_update": {
				const slimmed = slimFrame(frame);
				const toolCallId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
				const tool = this.runningTools.get(toolCallId);
				if (tool) tool.partial = slimmed.partialResult;
				this.emitEvent({ kind: "omp", frame: slimmed });
				return;
			}
			case "tool_execution_end": {
				const toolCallId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
				this.runningTools.delete(toolCallId);
				this.forward(frame);
				const toolName = typeof frame.toolName === "string" ? frame.toolName : "";
				if (toolName.toLowerCase().includes("todo")) this.scheduleStateRefresh();
				this.hooks.notifyChanged();
				return;
			}
			case "agent_start":
				this.agentActive = true;
				this.forward(frame);
				this.hooks.notifyChanged();
				return;
			case "agent_end":
				if (frame.isTerminal !== false) this.agentActive = false;
				this.forward(frame);
				this.scheduleStateRefresh();
				this.hooks.notifyChanged();
				return;
			case "turn_end":
				this.forward(frame);
				this.scheduleStateRefresh();
				return;
			case "session_settled":
				this.forward(frame);
				this.scheduleStateRefresh();
				return;
			case "prompt_result":
				if (typeof frame.id === "string") this.admittedPrompts.delete(frame.id);
				if ((frame.agentInvoked === false && frame.status === "completed") || (typeof frame.id === "string" && frame.id === this.extensionCommandId)) {
					void this.checkLocalHistory(typeof frame.id === "string" ? frame.id : undefined);
				}
				this.forward(frame);
				this.scheduleStateRefresh();
				return;
			case "session_info_update":
			case "model_changed":
			case "thinking_level_changed":
			case "goal_updated":
			case "queue_update":
				this.forward(frame);
				this.scheduleStateRefresh();
				return;
			case "auto_compaction_start":
			case "manual_compaction_start":
				this.compacting = true;
				this.forward(frame);
				this.hooks.notifyChanged();
				return;
			case "auto_compaction_end":
			case "manual_compaction_end":
				this.compacting = false;
				this.forward(frame);
				this.scheduleStateRefresh();
				this.hooks.notifyChanged();
				return;
			case "available_commands_update":
				if (Array.isArray(frame.commands)) {
					this.commands = frame.commands.filter((c): c is SlashCommandInfo => isRecord(c) && typeof c.name === "string");
				}
				this.forward(frame);
				return;
			case "extension_ui_request":
				this.handleUiRequest(frame);
				return;
			case "subagent_lifecycle":
				this.forward(frame);
				void this.refreshSubagents();
				return;
			default:
				this.forward(frame);
		}
	}

	private forward(frame: OmpFrame): void {
		this.emitEvent({ kind: "omp", frame: slimFrame(frame) });
	}

	private applyMessageUpdate(frame: OmpFrame): void {
		const messageId = typeof frame.messageId === "string" ? frame.messageId : "";
		const ev = frame.assistantMessageEvent;
		if (!isRecord(ev) || typeof ev.type !== "string") return;
		if (!this.streaming || this.streaming.messageId !== messageId) {
			this.streaming = { messageId, message: { role: "assistant", content: [] } };
		}
		this.streaming.message = applyAssistantDelta(this.streaming.message, ev as AssistantDeltaEvent);
	}

	private commitMessage(frame: OmpFrame): void {
		const message = frame.message;
		if (!isRecord(message) || typeof message.role !== "string") return;
		this.smallNativeHistory = false; // an appended message may be arbitrarily large
		const messageId = typeof frame.messageId === "string" ? frame.messageId : undefined;
		const display = displayMessage(message as AgentMessage, this.transcript.length, frame.entryId);
		const slim = display.message;
		if (messageId !== undefined) display.messageId = messageId;
		this.transcript.push(display);
		this.record.lastActivityAt = Date.now();
		if (slim.role === "assistant") this.record.lastAssistantAt = Date.now();
		if (this.firstUserText === undefined && slim.role === "user" && (slim.attribution === undefined || slim.attribution === "user")) {
			const text = messageText(slim).trim();
			if (text) this.firstUserText = text;
		}
		if (this.streaming && this.streaming.messageId === messageId) this.streaming = null;
		this.emitEvent({ kind: "message", message: display });
		this.hooks.notifyChanged();
	}

	private handleUiRequest(frame: OmpFrame): void {
		const method = typeof frame.method === "string" ? frame.method : "";
		if (method === "cancel") {
			const targetId = typeof frame.targetId === "string" ? frame.targetId : "";
			if (this.pendingUi.delete(targetId)) {
				this.emitEvent({ kind: "ui_pending", pendingUi: [...this.pendingUi.values()] });
				this.hooks.notifyChanged();
			}
			this.forward(frame);
			return;
		}
		if (ANSWERABLE_UI_METHODS[method] && typeof frame.id === "string") {
			const { type: _type, ...request } = frame;
			this.pendingUi.set(frame.id, request as unknown as UiRequest);
			this.emitEvent({ kind: "ui_pending", pendingUi: [...this.pendingUi.values()] });
			this.hooks.notifyChanged();
			return;
		}
		// Presentation requests (notify, setStatus, setWidget, setTitle, set_editor_text, open_url).
		this.forward(frame);
	}

	// -- state --------------------------------------------------------------------

	private scheduleStateRefresh(): void {
		if (this.stateTimer !== undefined) return;
		this.stateTimer = setTimeout(() => {
			this.stateTimer = undefined;
			void this.refreshStateNow();
		}, STATE_REFRESH_DEBOUNCE_MS);
		this.stateTimer.unref?.();
	}

	private async refreshStateNow(): Promise<void> {
		const client = this.client;
		if (!client || client.exited || this.closed || this.changingHistory) return;
		const epoch = this.historyToken;
		try {
			await client.request({ type: "get_state" }, { onData: data => {
				if (client === this.client && !this.changingHistory && epoch === this.historyToken) this.applyState(data, { emit: true, allowReload: true });
			} });
		} catch (err) {
			this.hooks.log("warn", `get_state refresh failed: ${errorMessage(err)}`);
		}
	}

	private invalidateHistory(): void {
		this.historyToken = crypto.randomUUID();
		this.record.historyPending = true;
		this.state = null;
		this.installHistory([]);
		this.subagents = [];
		this.emitEvent({ kind: "reset" });
		this.hooks.notifyChanged();
	}

	private finishHistoryRecovery(): void {
		// A guard captured while the actual path was unknown must never authorize input into the recovered path.
		this.historyToken = crypto.randomUUID();
		delete this.record.historyPending;
		this.hooks.notifyChanged();
	}

	private async readNativeState(client: OmpRpcClient): Promise<SlimState & { sessionId: string }> {
		const state = await client.request({ type: "get_state" });
		if (client !== this.client || !isRecord(state) || typeof state.sessionId !== "string" || !state.sessionId ||
			typeof state.isStreaming !== "boolean" || typeof state.isCompacting !== "boolean") throw new RpcError("Cannot identify current omp session");
		return state as SlimState & { sessionId: string };
	}

	private nativeIdentityChanged(sessionId: string, sessionFile: unknown): boolean {
		return sessionId !== this.record.ompSessionId || (this.state !== null && this.state.sessionFile !== sessionFile);
	}

	private applyState(data: unknown, opts: { emit: boolean; allowReload: boolean }): void {
		if (!isRecord(data)) return;
		const { systemPrompt: _systemPrompt, dumpTools: _dumpTools, ...rest } = data;
		const slim: SlimState = { ...rest, isStreaming: rest.isStreaming === true, isCompacting: rest.isCompacting === true };
		const sessionId = typeof slim.sessionId === "string" ? slim.sessionId : undefined;
		if (sessionId !== undefined && this.nativeIdentityChanged(sessionId, slim.sessionFile)) {
			this.smallNativeHistory = false;
			this.record.ompSessionId = sessionId;
			this.invalidateHistory();
			if (opts.allowReload) {
				void this.reloadHistory();
				void this.refreshSubagents();
			}
		}
		this.state = slim;
		if (opts.emit) this.emitEvent({ kind: "state", state: slim });
		this.hooks.notifyChanged();
	}

	private async refreshSubagents(): Promise<void> {
		const client = this.client;
		if (!client || client.exited) return;
		const epoch = this.historyToken;
		try {
			const data = await client.request({ type: "get_subagents" });
			if (client === this.client && epoch === this.historyToken && isRecord(data) && Array.isArray(data.subagents)) {
				this.subagents = data.subagents.filter((s): s is SubagentInfo => isRecord(s) && typeof s.id === "string");
				this.emitEvent({ kind: "subagents", subagents: this.subagents });
			}
		} catch (err) {
			this.hooks.log("warn", `get_subagents refresh failed: ${errorMessage(err)}`);
		}
	}

	// -- status ---------------------------------------------------------------------

	private deriveStatus(): SessionStatus {
		switch (this.phase) {
			case "dormant":
				return "dormant";
			case "starting":
				return "starting";
			case "error":
				return "error";
			case "exited":
				return "exited";
			case "ready":
				break;
		}
		if (this.pendingUi.size > 0) return "waiting";
		if (this.agentActive || this.runningTools.size > 0 || this.compacting || this.state?.isSettled === false) return "running";
		return "idle";
	}

	private title(): string {
		if (this.record.name !== undefined && this.record.name !== "") return clampTitle(this.record.name);
		const sessionName = this.state?.sessionName;
		if (typeof sessionName === "string" && sessionName !== "") return clampTitle(sessionName);
		if (this.firstUserText !== undefined) return clampTitle(this.firstUserText);
		return basename(this.record.cwd) || this.record.cwd;
	}

	// -- commands ---------------------------------------------------------------------

	private assertPromptSession(cmd: Extract<ClientCommand, { type: "prompt" }>, requireGuard = false): void {
		const guarded = requireGuard || cmd.expectedSessionId !== undefined || cmd.expectedHistoryToken !== undefined;
		if (this.record.identityUnconfirmed || this.record.historyPending || (guarded &&
			(cmd.expectedSessionId !== this.record.ompSessionId || cmd.expectedHistoryToken !== this.historyToken))) {
			throw new WorkspaceError("Review the current conversation before sending; nothing was sent.", "stale_session");
		}
		if (this.extensionCommandId) throw new WorkspaceError("A native extension command is still changing or checking the conversation", "session_busy");
	}

	private tryWorkspaceCommand(text: string, origin: CommandOrigin = { kind: "web" }): Promise<unknown> | null {
		const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
		if (!match || match[1] === undefined) return null;
		const handler = this.hooks.resolveWorkspaceCommand(match[1]);
		if (!handler) return null;
		return handler(this, match[2]?.trim() ?? "", origin).then(notice => {
			this.emitEvent({ kind: "notice", level: "info", message: notice });
			return { notice };
		});
	}

	private olderMessages(before: number, limit?: number): { messages: DisplayMessage[]; hasMore: boolean } {
		const end = Math.max(0, Math.min(before, this.transcript.length));
		const size = Math.max(1, Math.min(limit ?? OLDER_PAGE_DEFAULT, 500));
		const start = Math.max(0, end - size);
		return { messages: this.transcript.slice(start, end), hasMore: start > 0 };
	}

	private requireClient(): OmpRpcClient {
		const client = this.client;
		if (!client || client.exited) throw new WorkspaceError("omp process is not running", "process_exited");
		return client;
	}

	/** Check the parsed RPC name, not just a prefix: /model:x is a builtin, /plugin:x is a distinct extension. */
	private rpcPromptCommand(text: string, editing = false): SlashCommandInfo | undefined {
		const trimmed = text.trimStart();
		const token = /^\/(\S+)/.exec(trimmed)?.[1];
		if (!token) return undefined;
		if (editing && (token === "clear" || token === "queue" || this.hooks.resolveWorkspaceCommand(token))) {
			throw new WorkspaceError("Workspace commands cannot be sent as an edited message.", "unsupported_command");
		}
		const base = token.split(":", 1)[0]!;
		const customDelimiter = trimmed.length === token.length + 1 || trimmed[token.length + 1] === " ";
		for (const c of this.commands) {
			// Builtins split at colon/whitespace. Skills accept whitespace; other extensions split at a literal space.
			const name = c.source === "builtin" ? base : token;
			if ((c.name === name || c.aliases?.includes(name)) && (c.source === "builtin" || c.source === "skill" || customDelimiter)) {
				if (editing && c.source !== "skill") throw new WorkspaceError("Only prompts and skill invocations can be resent from history.", "unsupported_command");
				return c;
			}
		}
		if (base.includes("/")) return undefined; // absolute paths are prompts, not slash command names
		const hint = base === "rewind" || base === "branch" ? " Use Edit on the user message you want to resend." : "";
		throw new WorkspaceError(`/${token} is not an available omp RPC command; nothing was sent.${hint}`, "unsupported_command");
	}

	private assertResendIdle(state?: SlimState | null): void {
		const q = state?.queuedMessages;
		if (this.extensionCommandId || this.inFlightCommands || this.admittedPrompts.size || this.agentActive || this.compacting || this.runningTools.size || this.pendingUi.size ||
			state?.isStreaming || state?.isCompacting || state?.isSettled === false || state?.hasPendingAsyncWork || q?.steering.length || q?.followUp.length) {
			throw new WorkspaceError("Sending an edited message requires a settled session with no pending input", "session_busy");
		}
	}

	private async runEdit(cmd: EditCommand): Promise<MessageEditSource | ResendResult> {
		const client = this.requireClient();
		const sourceSessionId = this.record.ompSessionId;
		if (this.record.historyPending || cmd.sourceSessionId !== sourceSessionId || cmd.sourceHistoryToken !== this.historyToken) throw staleSelection();
		// Opening Edit is read-only. Only Send reserves the process through prompt admission.
		const sending = cmd.type === "resend_message";
		if (sending) {
			this.assertResendIdle();
			this.changingHistory = true;
		}
		try {
			const opened = sending ? this.openedEdits.get(cmd.entryId) : undefined;
			const row = sending ? opened?.row : Number.isSafeInteger(cmd.index) ? this.transcript[cmd.index] : undefined;
			if (!row?.editKey || (!sending && row.editKey !== cmd.editKey)) throw staleSelection();
			// Open needs all siblings to disambiguate legacy rows. Send rereads the target and everything
			// after it: /shake can change attachment bytes in place without changing any IDs or the leaf.
			const since = opened?.since;
			let history: NativeHistory;
			try {
				history = new NativeHistory(await client.request({ type: "get_entries", since }), since);
			} catch (err) {
				if (!(err instanceof RpcError) || err.code !== "unknown_since") throw err;
				if (client === this.client && cmd.sourceHistoryToken === this.historyToken) {
					this.invalidateHistory();
					void this.reloadHistory("history");
				}
				throw staleSelection();
			}
			const state = await this.readNativeState(client);
			if ((!sending && this.changingHistory) || cmd.sourceHistoryToken !== this.historyToken) throw staleSelection();
			if (sending || this.nativeIdentityChanged(state.sessionId, state.sessionFile)) this.applyState(state, { emit: true, allowReload: true });
			if (state.sessionId !== sourceSessionId || cmd.sourceHistoryToken !== this.historyToken) throw staleSelection();
			if (sending) this.assertResendIdle(state);
			if ((opened && opened.sessionFile !== state.sessionFile) || (this.lastEditLeaf !== undefined && !history.continuesFrom(this.lastEditLeaf))) {
				this.invalidateHistory();
				void this.reloadHistory("history");
				throw staleSelection();
			}
			const sourceTranscript = this.transcript;
			if (sourceTranscript[row.index] !== row) throw staleSelection();
			const source = history.editSource(row, sourceTranscript, sending ? cmd.entryId : undefined);
			if (!sending) {
				this.openedEdits.set(source.entryId, { row, since: history.beforeEntry(source.entryId), sessionFile: state.sessionFile });
				this.lastEditLeaf = history.leafId;
				return source;
			}
			if (typeof cmd.text !== "string" || (!cmd.text.trim() && !source.images.length)) throw new WorkspaceError("Enter a message to send.", "invalid_message");
			this.rpcPromptCommand(cmd.text, true);
			const prompt = client.prepareRequest({ type: "prompt", message: cmd.text, ...(source.images.length ? { images: source.images } : {}) });
			let data: unknown;
			try {
				data = await client.request({ type: "navigate_tree", entryId: source.entryId, summarize: false }, { timeoutMs: null, onData: result => {
					// Rotate before another frame, callback or snapshot can treat old rows as the new conversation.
					if (!isRecord(result) || result.cancelled !== true) this.invalidateHistory();
				} });
			} catch (err) {
				// Native documented refusals do not move the leaf. A failing hook or lost ACK may have moved it.
				if (err instanceof RpcError && err.command === "navigate_tree" &&
					(err.code === "session_busy" || err.code === "entry_not_found" || err.code === "ask_reanswer_unsupported")) throw err;
				if (this.historyToken === cmd.sourceHistoryToken) this.invalidateHistory();
				throw new WorkspaceError(`Could not confirm the tree navigation: ${errorMessage(err)}. Reload this conversation; no edited prompt was sent.`, "rewind_unknown");
			}
			if (!isRecord(data) || typeof data.cancelled !== "boolean") {
				throw new WorkspaceError("Unreadable tree navigation result. Reload this conversation; no edited prompt was sent.", "rewind_unknown");
			}
			if (data.cancelled) return { status: "cancelled" };
			try {
				const current = await this.readNativeState(client);
				if (current.sessionId !== sourceSessionId || current.sessionFile !== state.sessionFile) throw staleSelection();
				this.applyState(current, { emit: true, allowReload: false });
				this.assertResendIdle(current);
				const pendingRows = this.transcript, pendingLength = pendingRows.length;
				let checkedRows: DisplayMessage[] | undefined;
				if (!await this.loadHistory(rows => { checkedRows = rows; }) || !checkedRows) throw staleSelection();
				const rows = checkedRows, count = rows.length;
				// Recheck after paging: a hook can have started work or switched files during the reload.
				const final = await this.readNativeState(client);
				if (final.sessionId !== sourceSessionId || final.sessionFile !== state.sessionFile) throw staleSelection();
				const verify = (since?: string) => client.request({ type: "get_entries", since }, { onData: data => {
					if (this.client !== client || this.transcript !== pendingRows || pendingRows.length !== pendingLength) throw staleSelection();
					this.assertResendIdle(final);
					const restored = new NativeHistory(data, since);
					if (!restored.verifyNavigationFrom(history, source.entryId, sourceTranscript, row.index, rows)) return;
					this.rpcPromptCommand(cmd.text, true);
					this.lastError = undefined;
					// Install on the last proof response, before any following native event can be delivered.
					this.installHistory(rows);
					this.finishHistoryRecovery();
					this.emitEvent({ kind: "history" });
				} });
				await verify(history.cursor);
				if (this.transcript === pendingRows) await verify(); // compaction / native error sanitization: reread real ancestors
				if (this.transcript !== rows || rows.length !== count) throw staleSelection();
				this.assertResendIdle(final);
				this.rpcPromptCommand(cmd.text, true);
				void this.refreshSubagents();
			} catch (err) {
				const historyError = `Tree navigation completed, but the edit was not sent: ${errorMessage(err)}`;
				this.lastError = historyError;
				this.invalidateHistory();
				this.emitEvent({ kind: "notice", level: "warning", message: historyError });
				this.hooks.notifyChanged();
				return { status: "not_sent", reason: historyError };
			}
			try {
				await this.dispatchPrompt(client, prompt);
				return { status: "sent" };
			} catch (err) {
				// Only an explicit native rejection proves that the prompt was never admitted.
				if (err instanceof RpcError && err.command === "prompt") return { status: "not_sent", reason: err.message };
				throw new WorkspaceError(`Lost the prompt acknowledgement: ${errorMessage(err)}. Check this conversation; do not resend automatically.`, "rewind_unknown");
			}
		} finally {
			if (sending) this.changingHistory = false;
		}
	}

	private async dispatchPrompt(client: OmpRpcClient, prompt: PreparedRequest, extension = false): Promise<unknown> {
		if (this.extensionCommandId || (extension && (this.inFlightCommands > 1 || this.admittedPrompts.size || this.agentActive))) {
			throw new WorkspaceError("A native extension command needs exclusive input until its conversation is known", "session_busy");
		}
		if (extension) this.extensionCommandId = prompt.id;
		let check: Promise<void> | undefined;
		try {
			const data = await client.sendPrepared(prompt, { timeoutMs: null, onData: (response, requestId) => {
				if (!isRecord(response) || response.agentInvoked !== false) this.admittedPrompts.add(requestId);
				else check = this.checkLocalHistory(requestId);
			} });
			if (check) {
				this.scheduleStateRefresh();
				if (extension) await check;
			}
			return data;
		} catch (err) {
			if (extension && client === this.client) await this.checkLocalHistory(prompt.id, err instanceof RpcError && err.command === "prompt");
			throw err;
		}
	}

	private async runCommand(cmd: Exclude<ClientCommand, EditCommand>): Promise<unknown> {
		const client = this.requireClient();
		switch (cmd.type) {
			case "reload_history": {
				const state = await this.readNativeState(client);
				this.applyState(state, { emit: true, allowReload: false });
				if (!await this.loadHistory()) throw staleSelection();
				this.lastError = undefined;
				this.hooks.notifyChanged();
				this.emitEvent({ kind: "history" });
				void this.refreshSubagents();
				return { sessionId: state.sessionId };
			}
			case "prompt": {
				if (this.extensionCommandId) throw new WorkspaceError("A native extension command is in progress", "session_busy");
				const trimmed = cmd.text.trim();
				// /clear itself is TUI-only; sending that string as an RPC prompt can invoke the model instead.
				if (trimmed === "/clear" && !cmd.images?.length) {
					if (this.inFlightCommands > 1) throw new WorkspaceError("Another command is in progress", "session_busy");
					this.changingHistory = true;
					const epoch = this.historyToken;
					try {
						const result = await client.request({ type: "clear_context" }, { onData: () => this.invalidateHistory() });
						await this.reloadHistory("history");
						this.scheduleStateRefresh();
						return result;
					} catch (err) {
						if (epoch === this.historyToken && !(err instanceof RpcError && err.code === "session_busy")) this.invalidateHistory();
						throw err;
					} finally {
						this.changingHistory = false;
					}
				}
				const queueMatch = /^\/queue\s+([\s\S]+)$/.exec(trimmed);
				const text = queueMatch?.[1] ?? cmd.text;
				const command = this.rpcPromptCommand(text);
				const payload: JsonRecord = { type: "prompt", message: command ? text.trimStart() : text };
				if (queueMatch?.[1] !== undefined) {
					payload.streamingBehavior = "followUp";
				} else {
					const status = this.deriveStatus();
					const busy = status === "running" || status === "waiting";
					if (cmd.mode !== undefined || busy) payload.streamingBehavior = cmd.mode ?? "steer";
				}
				if (cmd.images !== undefined && cmd.images.length > 0) payload.images = cmd.images;
				return await this.dispatchPrompt(client, client.prepareRequest(payload), command?.source === "extension");
			}
			case "abort":
				return await client.request({ type: "abort" });
			case "abort_and_restore_queue":
				return await client.request({ type: "abort_and_restore_queue" });
			case "remove_queued":
				return await client.request({ type: "remove_queued_message", message: cmd.text, queue: cmd.queue });
			case "promote_queued":
				return await client.request({ type: "promote_queued_message", message: cmd.text });
			case "ui_response": {
				const id = cmd.response.id;
				if (!this.pendingUi.has(id)) {
					throw new WorkspaceError("This request was already answered", "ui_already_answered");
				}
				client.sendUiResponse(cmd.response);
				this.pendingUi.delete(id);
				this.emitEvent({ kind: "ui_pending", pendingUi: [...this.pendingUi.values()] });
				this.hooks.notifyChanged();
				return { ok: true };
			}
			case "set_model": {
				const payload: JsonRecord = { type: "set_model", provider: cmd.provider, modelId: cmd.modelId };
				if (cmd.thinkingLevel !== undefined) payload.thinkingLevel = cmd.thinkingLevel;
				if (cmd.role !== undefined) payload.role = cmd.role;
				const data = await client.request(payload);
				this.scheduleStateRefresh();
				return data;
			}
			case "set_thinking": {
				const data = await client.request({ type: "set_thinking_level", level: cmd.level });
				this.scheduleStateRefresh();
				return data;
			}
			case "model_picker": {
				const payload: JsonRecord = { type: "get_model_picker" };
				if (cmd.query !== undefined) payload.query = cmd.query;
				if (cmd.limit !== undefined) payload.limit = cmd.limit;
				return await client.request(payload);
			}
			case "compact": {
				const payload: JsonRecord = { type: "compact" };
				if (cmd.instructions !== undefined) payload.customInstructions = cmd.instructions;
				return await client.request(payload, { timeoutMs: null });
			}
			case "rename": {
				const data = await client.request({ type: "set_session_name", name: cmd.name });
				this.record.name = cmd.name;
				this.hooks.notifyChanged();
				return data;
			}
			case "steer_subagent":
				return await client.request({ type: "steer_subagent", subagentId: cmd.subagentId, message: cmd.message });
			case "cancel_subagent":
				return await client.request({ type: "cancel_subagent", subagentId: cmd.subagentId });
			case "subagent_messages": {
				const payload: JsonRecord = { type: "get_subagent_messages", subagentId: cmd.subagentId };
				if (cmd.fromByte !== undefined) payload.fromByte = cmd.fromByte;
				const data = await client.request(payload);
				if (isRecord(data) && Array.isArray(data.messages)) {
					return {
						...data,
						messages: data.messages.map(m => (isRecord(m) && typeof m.role === "string" ? slimMessage(m as AgentMessage) : m)),
					};
				}
				return data;
			}
			case "older_messages":
				// handled before spawn in command(); kept for exhaustiveness
				return this.olderMessages(cmd.before, cmd.limit);
			default: {
				const unreachable: never = cmd;
				throw new WorkspaceError(`Unknown command: ${JSON.stringify(unreachable)}`, "unknown_command");
			}
		}
	}

	// -- events ---------------------------------------------------------------------

	private emitEvent(event: SessionEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch (err) {
				this.hooks.log("error", `session listener failed: ${errorMessage(err)}`);
			}
		}
	}
}
