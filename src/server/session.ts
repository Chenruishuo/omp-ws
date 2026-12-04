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
	ImageContent,
	MessageEditSource,
	ModelRef,
	OmpFrame,
	ResendResult,
	RewindResult,
	RewindTargets,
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
import { assertRestoredContext, displayMessage, imageBlock, NativeHistory, staleSelection } from "./native-history.ts";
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
	/** A branch committed, but the child has not reported its new ID. Never reopen the old one. */
	identityUnconfirmed?: true;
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

type HistoryCommand = Extract<ClientCommand, { type: "rewind_targets" | "rewind" | "edit_message" | "resend_message" }>;

function rewindPreview(content: unknown, fallback: string): string {
	let text = typeof content === "string" ? content : "";
	if (Array.isArray(content)) {
		for (const block of content) {
			if (!isRecord(block)) continue;
			if (block.type === "text" && typeof block.text === "string") text += block.text.slice(0, 161 - text.length);
			else if (block.type === "toolCall" && typeof block.name === "string") text += `[${block.name}]`;
			else if (block.type === "image") text += "[image]";
			if (text.length >= 161) break;
		}
	}
	const line = text.slice(0, 160).replace(/\s+/g, " ").trim();
	return line ? line + (text.length > 160 ? "…" : "") : fallback;
}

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

	private readonly openedEdits = new Map<string, DisplayMessage>();
	private transcript: DisplayMessage[] = [];
	private firstUserText: string | undefined;
	private streaming: { messageId: string; message: AssistantMessage } | null = null;
	private readonly runningTools = new Map<string, RunningTool>();
	private readonly pendingUi = new Map<string, UiRequest>();
	private state: SlimState | null = null;
	private subagents: SubagentInfo[] = [];
	private commands: SlashCommandInfo[] = [];
	private agentActive = false;
	private rewinding = false;
	private nativeRewindPending = false;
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
			title: this.title(),
			cwd: this.record.cwd,
			status: this.deriveStatus(),
			createdAt: this.record.createdAt,
			lastActivityAt: this.record.lastActivityAt,
			pendingUi: this.pendingUi.size,
			queued: (queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0),
		};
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

	async command(cmd: ClientCommand, origin: CommandOrigin = { kind: "web" }): Promise<unknown> {
		try {
			if (this.rewinding && cmd.type !== "ui_response") throw new WorkspaceError("A rewind operation is in progress", "session_busy");
			if (this.record.identityUnconfirmed && cmd.type !== "reload_history" && cmd.type !== "ui_response" && cmd.type !== "abort") {
				throw new WorkspaceError("Rewind committed. Reload history to identify the new session before continuing.", "stale_session");
			}
			if (cmd.type === "prompt") {
				this.assertPromptSession(cmd.expectedSessionId);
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
			if (this.rewinding) throw new WorkspaceError("A rewind operation is in progress", "session_busy");
			if (cmd.type === "rewind_targets" || cmd.type === "rewind" || cmd.type === "edit_message" || cmd.type === "resend_message") return await this.runRewind(cmd);
			this.inFlightCommands++;
			try {
				if (cmd.type === "prompt" && cmd.expectedSessionId !== undefined) {
					this.assertPromptSession(cmd.expectedSessionId);
					const state = await this.readNativeState(this.requireClient());
					if (state.sessionId !== this.record.ompSessionId) this.applyState(state, { emit: true, allowReload: true });
					this.assertPromptSession(cmd.expectedSessionId);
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
		if (this.nativeRewindPending) this.invalidateNativeIdentity();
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
		if (this.record.identityUnconfirmed) throw new WorkspaceError("Native identity was lost after rewind. Resume the saved branch separately.", "stale_session");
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
		if (this.nativeRewindPending) this.invalidateNativeIdentity();
		this.admittedPrompts.clear();
		this.streaming = null;
		this.runningTools.clear();
		this.agentActive = false;
		this.compacting = false;
		if (this.pendingUi.size > 0) {
			this.pendingUi.clear();
			this.emitEvent({ kind: "ui_pending", pendingUi: [] });
		}
		const tail = info.stderrTail ? `\n${info.stderrTail}` : "";
		this.emitEvent({ kind: "notice", level: "error", message: `omp exited unexpectedly (code ${info.code ?? "?"})${tail}` });
		this.emitEvent({ kind: "reset" });
		this.hooks.notifyChanged();
	}

	// -- history ----------------------------------------------------------------

	private async loadHistory(): Promise<void> {
		const client = this.requireClient();
		const sessionId = this.record.ompSessionId;
		const install = (messages: unknown[]) => {
			if (client === this.client && sessionId === this.record.ompSessionId && !this.record.identityUnconfirmed) this.installHistory(messages);
		};
		const collected: unknown[] = [];
		let cursor: string | undefined;
		try {
			do {
				await client.request({ type: "get_messages_page", cursor, limit: 100 }, { onData: page => {
					if (!isRecord(page) || !Array.isArray(page.messages)) throw new RpcError("Malformed get_messages_page response");
					collected.push(...page.messages);
					cursor = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined;
					if (!cursor) install(collected);
				} });
			} while (cursor);
		} catch (err) {
			if (!(err instanceof RpcError) || (err.code !== "session_busy" && err.code !== "stale_cursor")) throw err;
			await client.request({ type: "get_messages" }, { onData: data => {
				if (!isRecord(data) || !Array.isArray(data.messages)) throw new RpcError("Malformed get_messages response");
				install(data.messages);
			} });
		}
	}

	private installHistory(collected: unknown[]): void {
		const messages = collected.filter((m): m is AgentMessage => isRecord(m) && typeof m.role === "string");
		this.openedEdits.clear();
		this.transcript = messages.map((message, index) => displayMessage(message, index));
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

	private async reloadHistory(kind: "reset" | "history" = "reset"): Promise<void> {
		const client = this.client, sessionId = this.record.ompSessionId;
		try {
			await this.loadHistory();
			if (client && client === this.client && sessionId === this.record.ompSessionId) this.emitEvent({ kind });
		} catch (err) {
			this.hooks.log("warn", `history reload failed: ${errorMessage(err)}`);
		}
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
				if (frame.agentInvoked === false && frame.status === "completed") void this.reloadHistory("history");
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
		if (!client || client.exited || this.closed || this.rewinding) return;
		const sessionId = this.record.ompSessionId;
		try {
			await client.request({ type: "get_state" }, { onData: data => {
				if (client === this.client && !this.rewinding && sessionId === this.record.ompSessionId) this.applyState(data, { emit: true, allowReload: true });
			} });
		} catch (err) {
			this.hooks.log("warn", `get_state refresh failed: ${errorMessage(err)}`);
		}
	}

	private invalidateNativeIdentity(): void {
		this.record.identityUnconfirmed = true;
		this.state = null;
		this.installHistory([]);
		this.subagents = [];
		this.hooks.notifyChanged();
	}

	private async readNativeState(client: OmpRpcClient): Promise<SlimState & { sessionId: string }> {
		const state = await client.request({ type: "get_state" });
		if (client !== this.client || !isRecord(state) || typeof state.sessionId !== "string" || !state.sessionId ||
			typeof state.isStreaming !== "boolean" || typeof state.isCompacting !== "boolean" ||
			(this.record.identityUnconfirmed && state.sessionId === this.record.ompSessionId)) throw new RpcError("Cannot identify current omp session");
		return state as SlimState & { sessionId: string };
	}

	private applyState(data: unknown, opts: { emit: boolean; allowReload: boolean }): void {
		if (!isRecord(data)) return;
		const { systemPrompt: _systemPrompt, dumpTools: _dumpTools, ...rest } = data;
		const slim: SlimState = { ...rest, isStreaming: rest.isStreaming === true, isCompacting: rest.isCompacting === true };
		this.state = slim;
		const sessionId = typeof slim.sessionId === "string" ? slim.sessionId : undefined;
		if (sessionId !== undefined && sessionId !== this.record.ompSessionId) {
			this.record.ompSessionId = sessionId;
			delete this.record.identityUnconfirmed;
			this.installHistory([]);
			this.subagents = [];
			if (opts.allowReload) {
				void this.reloadHistory();
				void this.refreshSubagents();
			}
		}
		if (opts.emit) this.emitEvent({ kind: "state", state: slim });
		this.hooks.notifyChanged();
	}

	private async refreshSubagents(): Promise<void> {
		const client = this.client;
		if (!client || client.exited) return;
		const sessionId = this.record.ompSessionId;
		try {
			const data = await client.request({ type: "get_subagents" });
			if (client === this.client && sessionId === this.record.ompSessionId && isRecord(data) && Array.isArray(data.subagents)) {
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

	private assertPromptSession(expected: string | undefined): void {
		if (this.record.identityUnconfirmed || (expected !== undefined && expected !== this.record.ompSessionId)) {
			throw new WorkspaceError("The native session changed. Review the current conversation before sending; nothing was sent.", "stale_session");
		}
	}

	private tryWorkspaceCommand(text: string, origin: CommandOrigin): Promise<unknown> | null {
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
	private rpcPromptText(text: string, editing = false): string {
		const trimmed = text.trimStart();
		const token = /^\/(\S+)/.exec(trimmed)?.[1];
		if (!token) return text;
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
				return editing ? text : trimmed;
			}
		}
		if (base.includes("/")) return text; // absolute paths are prompts, not slash command names
		const hint = base === "rewind" || base === "branch" ? " Use the workspace Rewind picker." : "";
		throw new WorkspaceError(`/${token} is not an available omp RPC command; nothing was sent.${hint}`, "unsupported_command");
	}

	private assertRewindIdle(state?: SlimState | null): void {
		const q = state?.queuedMessages;
		if (this.inFlightCommands || this.admittedPrompts.size || this.agentActive || this.compacting || this.runningTools.size || this.pendingUi.size ||
			state?.isStreaming || state?.isCompacting || state?.isSettled === false || state?.hasPendingAsyncWork || q?.steering.length || q?.followUp.length) {
			throw new WorkspaceError("Rewind requires a settled session with no pending input", "session_busy");
		}
	}

	private async runRewind(cmd: HistoryCommand): Promise<RewindTargets | RewindResult | MessageEditSource | ResendResult> {
		const client = this.requireClient();
		const sourceSessionId = this.record.ompSessionId;
		if (cmd.type !== "rewind_targets" && cmd.sourceSessionId !== sourceSessionId) throw staleSelection();
		if (cmd.type !== "edit_message") this.assertRewindIdle();
		// Only a mutation reserves the process. A picker listing may go stale, but never blocks prompt/abort.
		const switching = cmd.type === "rewind" || cmd.type === "resend_message";
		if (switching) this.rewinding = true;
		try {
			let row: DisplayMessage | undefined;
			if (cmd.type === "edit_message") {
				row = Number.isSafeInteger(cmd.index) ? this.transcript[cmd.index] : undefined;
				if (!row?.editKey || row.editKey !== cmd.editKey) throw staleSelection();
			} else if (cmd.type === "resend_message") {
				row = this.openedEdits.get(cmd.entryId);
				if (!row) throw staleSelection();
			}
			const history = new NativeHistory(await client.request({ type: "get_entries" }));
			const state = await this.readNativeState(client);
			if ((!switching && this.rewinding) || this.record.ompSessionId !== sourceSessionId) throw staleSelection();
			if (cmd.type !== "edit_message" || state.sessionId !== sourceSessionId) this.applyState(state, { emit: true, allowReload: true });
			if (state.sessionId !== sourceSessionId) throw staleSelection();
			if (cmd.type !== "edit_message") this.assertRewindIdle(state);
			const sourceTranscript = this.transcript;
			let prompt: PreparedRequest | undefined;
			let selected: { role: string; content: unknown };
			if (cmd.type === "edit_message" || cmd.type === "resend_message") {
				if (!row || this.transcript[row.index] !== row) throw staleSelection();
				const source = history.editSource(row, sourceTranscript, cmd.type === "resend_message" ? cmd.entryId : undefined);
				if (cmd.type === "edit_message") {
					this.openedEdits.set(source.entryId, row);
					return source;
				}
				if (typeof cmd.text !== "string" || (!cmd.text.trim() && !source.images.length)) throw new WorkspaceError("Enter a message to send.", "invalid_message");
				prompt = client.prepareRequest({ type: "prompt", message: this.rpcPromptText(cmd.text, true), ...(source.images.length ? { images: source.images } : {}) });
				selected = { role: "user", content: row.message.content };
			} else if (cmd.type === "rewind_targets") {
				const targets = Array.from(history.rewindChoices(), ({ entryId, role, label }) => ({ entryId, role, preview: rewindPreview(label, role) }));
				return { sourceSessionId, targets };
			} else {
				const choice = history.rewindChoices(cmd.entryId).next();
				if (choice.done) throw staleSelection();
				selected = choice.value;
			}
			const branch = selected.role === "user";
			if (!branch && history.leafId === cmd.entryId) return { cancelled: false, sessionId: sourceSessionId, unchanged: true };
			this.nativeRewindPending = true;
			let data: unknown;
			try {
				data = await client.request({ type: branch ? "branch" : "fork", entryId: cmd.entryId }, { timeoutMs: null, onData: response => {
					this.nativeRewindPending = false;
					if (!isRecord(response) || response.cancelled !== true) this.invalidateNativeIdentity();
					else if (this.closed) delete this.record.identityUnconfirmed; // a confirmed cancellation still owns the source
				} });
			} catch (err) {
				// A native hook/rebuild may fail *after* switching files. An error ACK alone is not proof of rollback.
				const current = await this.readNativeState(client).catch(() => null);
				if (current?.sessionId === sourceSessionId) throw err;
				this.invalidateNativeIdentity();
				this.emitEvent({ kind: "reset" });
				throw new WorkspaceError(`Could not confirm the branch outcome: ${errorMessage(err)}. Inspect history before retrying.`, "rewind_unknown");
			} finally {
				this.nativeRewindPending = false;
			}
			if (!isRecord(data) || typeof data.cancelled !== "boolean") {
				this.emitEvent({ kind: "reset" });
				throw new WorkspaceError("omp returned an unreadable rewind result; check saved sessions before retrying.", "rewind_unknown");
			}
			if (data.cancelled) return prompt ? { status: "cancelled" } : { cancelled: true };
			// A native commit is irreversible. Preserve the draft even if identity discovery or paging fails.
			const draft: { text?: string; images?: ImageContent[] } = {};
			if (branch && !prompt) {
				if (typeof data.text === "string") draft.text = data.text;
				// In omp 19.4.2 branch returns the editor text but omits attached images.
				const content = data.images ?? selected.content;
				if (Array.isArray(content)) {
					const images = content.filter(imageBlock);
					if (images.length) draft.images = images;
				}
			}
			let childId: string;
			try {
				const child = await this.readNativeState(client);
				childId = child.sessionId;
				this.applyState(child, { emit: true, allowReload: false });
				this.emitEvent({ kind: "reset" });
				await this.loadHistory();
				this.emitEvent({ kind: "history" });
				void this.refreshSubagents();
				this.lastError = undefined;
				if (!prompt) return { cancelled: false, sessionId: childId, ...draft };
				// Hooks may have started work or changed sessions. Dispatch only into the identified, idle child.
				const current = await this.readNativeState(client);
				if (current.sessionId !== childId) {
					this.applyState(current, { emit: true, allowReload: true });
					throw staleSelection();
				}
				this.assertRewindIdle(current);
				if (cmd.type === "resend_message" && row) {
					assertRestoredContext(sourceTranscript, row.index, this.transcript);
					this.rpcPromptText(cmd.text, true);
				}
			} catch (err) {
				const historyError = `Rewind committed, but ${prompt ? "the edit could not be sent" : "the new history could not be loaded"}: ${errorMessage(err)}`;
				this.lastError = historyError;
				if (this.record.identityUnconfirmed) this.emitEvent({ kind: "reset" });
				this.emitEvent({ kind: "notice", level: "warning", message: historyError });
				this.hooks.notifyChanged();
				if (prompt) return { status: "not_sent", reason: historyError };
				return this.record.identityUnconfirmed ? { cancelled: false, historyError, ...draft }
					: { cancelled: false, sessionId: this.record.ompSessionId, historyError, ...draft };
			}
			try {
				await this.dispatchPrompt(client, prompt);
				return { status: "sent" };
			} catch (err) {
				// Only an explicit native rejection proves that the prompt was never admitted.
				if (err instanceof RpcError && err.command === "prompt") return { status: "not_sent", reason: err.message };
				throw new WorkspaceError(`Lost the prompt acknowledgement: ${errorMessage(err)}. Check the branch; do not resend automatically.`, "rewind_unknown");
			}
		} finally {
			if (switching) this.rewinding = false;
		}
	}

	private async dispatchPrompt(client: OmpRpcClient, prompt: PreparedRequest): Promise<unknown> {
		const data = await client.sendPrepared(prompt, { timeoutMs: null, onData: (response, requestId) => {
			// A rejected ticket may emit prompt_result too. Retire only the matching admission.
			if (!isRecord(response) || response.agentInvoked !== false) this.admittedPrompts.add(requestId);
		} });
		if (isRecord(data) && data.agentInvoked === false) {
			void this.reloadHistory("history");
			this.scheduleStateRefresh();
		}
		return data;
	}

	private async runCommand(cmd: Exclude<ClientCommand, HistoryCommand>): Promise<unknown> {
		const client = this.requireClient();
		switch (cmd.type) {
			case "reload_history": {
				const state = await this.readNativeState(client);
				this.applyState(state, { emit: true, allowReload: false });
				await this.loadHistory();
				this.lastError = undefined;
				this.hooks.notifyChanged();
				this.emitEvent({ kind: "history" });
				void this.refreshSubagents();
				return { sessionId: state.sessionId };
			}
			case "prompt": {
				const trimmed = cmd.text.trim();
				// /clear itself is TUI-only; sending that string as an RPC prompt can invoke the model instead.
				if (trimmed === "/clear" && !cmd.images?.length) {
					const result = await client.request({ type: "clear_context" });
					await this.reloadHistory("history");
					this.scheduleStateRefresh();
					return result;
				}
				const queueMatch = /^\/queue\s+([\s\S]+)$/.exec(trimmed);
				const payload: JsonRecord = { type: "prompt" };
				if (queueMatch?.[1] !== undefined) {
					payload.message = this.rpcPromptText(queueMatch[1]);
					payload.streamingBehavior = "followUp";
				} else {
					payload.message = this.rpcPromptText(cmd.text);
					const status = this.deriveStatus();
					const busy = status === "running" || status === "waiting";
					if (cmd.mode !== undefined || busy) payload.streamingBehavior = cmd.mode ?? "steer";
				}
				if (cmd.images !== undefined && cmd.images.length > 0) payload.images = cmd.images;
				return await this.dispatchPrompt(client, client.prepareRequest(payload));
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
