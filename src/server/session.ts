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
	ModelRef,
	OmpFrame,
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
import { OmpRpcClient, RpcError, type LogFn, type RpcExitInfo } from "./rpc-client.ts";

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

export class WorkspaceSession implements SessionHandle {
	readonly id: string;
	readonly record: SessionRecord;

	private readonly hooks: SessionHostHooks;
	private readonly canvas: SessionCanvas;
	private readonly listeners = new Set<(event: SessionEvent) => void>();

	private client: OmpRpcClient | null = null;
	private phase: "dormant" | "starting" | "ready" | "exited" | "error" = "dormant";
	private startPromise: Promise<void> | null = null;
	/** Pass preset/model/thinking argv only on the very first spawn of a new session. */
	private fresh: boolean;
	private closed = false;
	private lastError: string | undefined;

	private transcript: DisplayMessage[] = [];
	private firstUserText: string | undefined;
	private streaming: { messageId: string; message: AssistantMessage } | null = null;
	private readonly runningTools = new Map<string, RunningTool>();
	private readonly pendingUi = new Map<string, UiRequest>();
	private state: SlimState | null = null;
	private subagents: SubagentInfo[] = [];
	private commands: SlashCommandInfo[] = [];
	private agentActive = false;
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
			if (cmd.type === "prompt") {
				const intercepted = await this.tryWorkspaceCommand(cmd.text, origin);
				if (intercepted !== null) return intercepted;
			}
			if (cmd.type === "older_messages") return this.olderMessages(cmd.before, cmd.limit);
			// session_start hooks may be waiting for this reply before negotiation can finish.
			if (cmd.type === "ui_response" && this.client && !this.closed) return await this.runCommand(cmd);
			await this.ensureStarted();
			return await this.runCommand(cmd);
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
			const commandsData = await client.request({ type: "get_available_commands" });
			if (isRecord(commandsData) && Array.isArray(commandsData.commands)) {
				this.commands = commandsData.commands.filter((c): c is SlashCommandInfo => isRecord(c) && typeof c.name === "string");
			}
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
		const client = this.client;
		if (!client) return;
		const sessionId = this.record.ompSessionId;
		const install = (messages: unknown[]) => {
			if (client === this.client && sessionId === this.record.ompSessionId) this.installHistory(messages);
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
		this.transcript = messages.map((message, index) => ({ index, message: slimMessage(message) }));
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

	private async reloadHistory(): Promise<void> {
		try {
			await this.loadHistory();
			this.emitEvent({ kind: "reset" });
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
			case "session_info_update":
			case "prompt_result":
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
		const slim = slimMessage(message as AgentMessage);
		const display: DisplayMessage = { index: this.transcript.length, message: slim };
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
		if (!client || client.exited || this.closed) return;
		try {
			await client.request({ type: "get_state" }, { onData: data => {
				if (client === this.client) this.applyState(data, { emit: true, allowReload: true });
			} });
		} catch (err) {
			this.hooks.log("warn", `get_state refresh failed: ${errorMessage(err)}`);
		}
	}

	private applyState(data: unknown, opts: { emit: boolean; allowReload: boolean }): void {
		if (!isRecord(data)) return;
		const { systemPrompt: _systemPrompt, dumpTools: _dumpTools, ...rest } = data;
		const slim: SlimState = { ...rest, isStreaming: rest.isStreaming === true, isCompacting: rest.isCompacting === true };
		this.state = slim;
		const sessionId = typeof slim.sessionId === "string" ? slim.sessionId : undefined;
		if (sessionId !== undefined && sessionId !== this.record.ompSessionId) {
			this.record.ompSessionId = sessionId;
			if (opts.allowReload) void this.reloadHistory();
		}
		if (opts.emit) this.emitEvent({ kind: "state", state: slim });
		this.hooks.notifyChanged();
	}

	private async refreshSubagents(): Promise<void> {
		const client = this.client;
		if (!client || client.exited) return;
		try {
			const data = await client.request({ type: "get_subagents" });
			if (isRecord(data) && Array.isArray(data.subagents)) {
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

	private async tryWorkspaceCommand(text: string, origin: CommandOrigin): Promise<unknown | null> {
		const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
		if (!match || match[1] === undefined) return null;
		const handler = this.hooks.resolveWorkspaceCommand(match[1]);
		if (!handler) return null;
		const notice = await handler(this, match[2]?.trim() ?? "", origin);
		this.emitEvent({ kind: "notice", level: "info", message: notice });
		return { notice };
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

	private async runCommand(cmd: ClientCommand): Promise<unknown> {
		const client = this.requireClient();
		switch (cmd.type) {
			case "prompt": {
				const trimmed = cmd.text.trim();
				const queueMatch = /^\/queue\s+([\s\S]+)$/.exec(trimmed);
				const payload: JsonRecord = { type: "prompt" };
				if (queueMatch?.[1] !== undefined) {
					payload.message = queueMatch[1];
					payload.streamingBehavior = "followUp";
				} else {
					payload.message = cmd.text;
					const status = this.deriveStatus();
					const busy = status === "running" || status === "waiting";
					if (cmd.mode !== undefined || busy) payload.streamingBehavior = cmd.mode ?? "steer";
				}
				if (cmd.images !== undefined && cmd.images.length > 0) payload.images = cmd.images;
				// Resolves on admission (the prompt response), not on turn end.
				const data = await client.request(payload, { timeoutMs: null });
				if (isRecord(data) && data.agentInvoked === false) {
					// A locally completed slash command (e.g. /clear) can rewrite the
					// visible history without changing the session id.
					void this.reloadHistory();
					this.scheduleStateRefresh();
				}
				return data;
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
