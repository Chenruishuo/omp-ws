// WorkspaceSession: one workspace session = one (lazily spawned) omp child.
// Implements SessionHandle per docs/ARCHITECTURE.md (process model, display
// transcript, status derivation, prompt routing).
import { basename } from "node:path";
import type { OmpSessionStore } from "./omp-sessions.ts";
import { moveDestination } from "./paths.ts";
import { applyAssistantDelta, isRecord, messageText, slimFrame, slimMessage, type JsonRecord } from "../shared/messages.ts";
import type {
	AgentMessage,
	AssistantDeltaEvent,
	AssistantMessage,
	BtwHistoryRecord,
	BtwHistoryTurn,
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
import { displayMessage, isTranscriptPrefix, NativeHistory, sameContextItem, staleSelection } from "./native-history.ts";
import { OmpRpcClient, RpcError, type LogFn, type PreparedRequest, type RpcExitInfo } from "./rpc-client.ts";

export const WORKSPACE_SYSTEM_PROMPT = [
	"You are running inside omp-ws, a browser workspace. The user reads your replies",
	"rendered as Markdown (GFM, KaTeX math with `$…$`/`$$…$$`, highlighted code).",
	"Link local files so they open in the workspace viewer: `[app.py:42](/abs/path/app.py:42)`,",
	"`[range](/abs/path/app.py#L10-L20)`, cwd-relative paths work too; link diffs as",
	"`[changes](diff:HEAD:path/to/file)` or `[commit](diff:<sha>)`. Embed local images",
	"with `![alt](/abs/path.png)`. Use the `canvas_show` tool for rich HTML output",
	"(dashboards, charts, reports).",
	"Workspace moves change the session directory only. Despite any session-transfer notice, do not assume project files moved; verify paths before using them.",
].join("\n");

/** Persisted session entry (state.json `sessions[]`). */
export interface SessionRecord {
	id: string;
	ompSessionId: string;
	/** Legacy branch-copy operation lost the new native ID. Never reopen the old ID implicitly. */
	identityUnconfirmed?: true;
	/** Native ID is known, but the current conversation has not been reloaded. */
	historyPending?: true;
	/** Side-question records the user hid in this workspace (omp keeps them). */
	hiddenBtw?: string[];
	cwd: string;
	preset?: string;
	model?: string;
	thinkingLevel?: string;
	name?: string;
	/** A new workspace ID that has never held a saved conversation. */
	unwritten?: true;
	/** Durably recorded before transferring a saved session, cleared when the new cwd is committed. */
	movingTo?: string;
	/** Preserve requested launch overrides across restarts until the first successful spawn. */
	launchPending?: true;
	/** Explicitly closed by the user; stays parked without spawning omp until woken or messaged. */
	suspended?: true;
	/** Folded away in the sidebar; display only. */
	folded?: true;
	/** Ephemeral scratch session: spawned with `--no-session`, never written to state.json, cleaned up on close. */
	ephemeral?: true;
	createdAt: number;
	lastActivityAt: number;
	lastAssistantAt?: number;
	canvasToken: string;
	canvas?: CanvasRecord;
}

/** Hub-side services a session needs. */
export interface SessionHostHooks {
	ompPath: string;
	store: OmpSessionStore;
	canvas: CanvasManager;
	resolveWorkspaceCommand: (name: string) => WorkspaceCommandHandler | undefined;
	/** Record and/or summary changed: hub persists state.json and broadcasts. */
	notifyChanged: () => void;
	/** Optional atomic state.json flush for durability-sensitive state transitions (e.g. suspend). */
	flushPersist?: (strict?: boolean) => Promise<void>;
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

function isBtwTurn(v: unknown): v is BtwHistoryTurn {
	return isRecord(v) && typeof v.question === "string" && typeof v.answer === "string" && typeof v.status === "string";
}

function isBtwRecord(v: unknown): v is BtwHistoryRecord {
	return isRecord(v) && typeof v.id === "string" && isBtwTurn(v);
}

type EditCommand = Extract<ClientCommand, { type: "edit_message" | "resend_message" }>;

// Reject unknown wire commands before they can even start a dormant session.
const COMMANDS = {
	prompt: true, abort: true, abort_and_restore_queue: true, remove_queued: true, promote_queued: true,
	ui_response: true, set_model: true, set_thinking: true, model_picker: true, compact: true,
	edit_message: true, resend_message: true, reload_history: true, restart: true, move: true, suspend: true, wake: true, rename: true, fold: true, older_messages: true, tool_detail: true,
	steer_subagent: true, cancel_subagent: true, subagent_messages: true, btw: true, btw_cancel: true, btw_hide: true,
} satisfies Record<ClientCommand["type"], true>;

export class WorkspaceSession implements SessionHandle {
	readonly id: string;
	readonly record: SessionRecord;

	private readonly hooks: SessionHostHooks;
	private readonly canvas: SessionCanvas;
	private readonly listeners = new Set<(event: SessionEvent) => void>();

	private client: OmpRpcClient | null = null;
	private phase: "dormant" | "suspended" | "starting" | "ready" | "exited" | "error" = "dormant";
	private startPromise: Promise<void> | null = null;
	private closingClient: Promise<void> | null = null;
	private restartGate: Promise<void> | null = null;
	/** Apply requested launch overrides only on the first successful start after registration. */
	private fresh: boolean;
	private closed = false;
	private lastError: string | undefined;

	private historyToken = crypto.randomUUID();
	private historySynced = false;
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
	private btw: BtwHistoryRecord[] = [];
	private runStartedAt: number | undefined;
	private lastProgressAt: number | undefined;
	private agentActive = false;
	private changingHistory = false;
	private inFlightCommands = 0;
	private readonly admittedPrompts = new Set<string>();
	private compacting = false;
	/** Native context rewrites (completed compactions) seen, and how many the shown rows were read after. */
	private contextEpoch = 0;
	private shownEpoch = 0;
	private feishuLinked = false;
	private stateTimer: Timer | undefined;

	constructor(record: SessionRecord, fresh: boolean, hooks: SessionHostHooks) {
		this.id = record.id;
		this.record = record;
		this.phase = record.suspended ? "suspended" : "dormant";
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
		if (!this.historySynced) summary.historySynced = false;
		if (this.record.identityUnconfirmed) summary.historyRecovery = "resume";
		else if (this.record.historyPending) summary.historyRecovery = "reload";
		if (this.record.preset !== undefined) summary.preset = this.record.preset;
		const model = state?.model ? { provider: state.model.provider, id: state.model.id } : parseModelString(this.record.model);
		if (model) summary.model = model;
		const thinkingLevel = state?.thinkingLevel ?? this.record.thinkingLevel;
		if (thinkingLevel !== undefined) summary.thinkingLevel = thinkingLevel;
		if (this.lastError !== undefined) summary.error = this.lastError;
		if (this.record.lastAssistantAt !== undefined) summary.lastAssistantAt = this.record.lastAssistantAt;
		if (summary.status === "running" || summary.status === "waiting") {
			if (this.runStartedAt !== undefined) summary.runStartedAt = this.runStartedAt;
			if (this.lastProgressAt !== undefined) summary.lastProgressAt = this.lastProgressAt;
		}
		const percent = state?.contextUsage?.percent;
		if (typeof percent === "number") summary.contextPercent = percent;
		if (this.feishuLinked) summary.feishuLinked = true;
		if (this.record.ephemeral) summary.ephemeral = true;
		if (this.record.folded) summary.folded = true;
		return summary;
	}

	async snapshot(): Promise<SessionSnapshot> {
		while (this.restartGate) await this.restartGate;
		if (this.phase === "suspended") return this.currentSnapshot();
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
			btw: this.btw,
			btwHidden: this.record.hiddenBtw ?? [],
		};
	}

	subscribe(listener: (event: SessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async command(cmd: ClientCommand, origin?: CommandOrigin): Promise<unknown> {
		try {
			if (!Object.hasOwn(COMMANDS, cmd.type)) throw new WorkspaceError(`Unknown command: ${cmd.type}`, "unknown_command");
			// Workspace-only display state: needs no process and never touches the conversation.
			if (cmd.type === "btw_hide") return this.hideBtw(cmd.recordId, cmd.hidden);
			if (cmd.type === "fold") return this.setFolded(cmd.folded);
			if (this.changingHistory && cmd.type !== "ui_response") throw new WorkspaceError("Conversation history is changing", "session_busy");
			if (this.extensionCommandId && (cmd.type === "resend_message" || cmd.type === "reload_history" || cmd.type === "restart" || cmd.type === "suspend" || cmd.type === "wake" || cmd.type === "btw")) {
				throw new WorkspaceError("A native extension command is still changing or checking the conversation", "session_busy");
			}
			if ((cmd.type === "edit_message" || cmd.type === "resend_message") &&
				(cmd.sourceSessionId !== this.record.ompSessionId || cmd.sourceHistoryToken !== this.historyToken || this.record.historyPending)) throw staleSelection();
			if (cmd.type === "move") {
				if (this.record.ephemeral) throw new WorkspaceError("Temporary sessions cannot be moved.", "unsupported_command");
				if (typeof cmd.cwd !== "string" || cmd.expectedCwd !== this.record.cwd) throw new WorkspaceError("Review the current directory before moving.", "stale_session");
				return await this.restart({ expectedSessionId: cmd.expectedSessionId, expectedHistoryToken: cmd.expectedHistoryToken, requireGuard: true }, cmd.cwd);
			}
			if (cmd.type === "restart") {
				const guarded = cmd.expectedSessionId !== undefined || cmd.expectedHistoryToken !== undefined;
				return await this.restart(guarded ? { expectedSessionId: cmd.expectedSessionId, expectedHistoryToken: cmd.expectedHistoryToken, requireGuard: false } : undefined);
			}
			if (cmd.type === "suspend") {
				const guarded = cmd.expectedSessionId !== undefined || cmd.expectedHistoryToken !== undefined;
				return await this.suspend(guarded ? { expectedSessionId: cmd.expectedSessionId, expectedHistoryToken: cmd.expectedHistoryToken, requireGuard: false } : undefined);
			}
			if (cmd.type === "wake") {
				await this.ensureStarted();
				return { sessionId: this.record.ompSessionId };
			}
			if (cmd.type === "rename" && this.phase === "suspended" && !this.client) {
				this.record.name = cmd.name;
				this.hooks.notifyChanged();
				return {};
			}
			if (this.record.identityUnconfirmed && cmd.type !== "reload_history" && cmd.type !== "ui_response" && cmd.type !== "abort") {
				throw new WorkspaceError("Reload history to identify the current native session before continuing.", "stale_session");
			}
			const isBareRestartPrompt = cmd.type === "prompt" && /^\/restart$/i.test(cmd.text.trim()) && !cmd.images?.length;
			const isBareSuspendPrompt = cmd.type === "prompt" && /^\/(?:sleep|suspend)$/i.test(cmd.text.trim()) && !cmd.images?.length;
			const isBareWakePrompt = cmd.type === "prompt" && /^\/wake$/i.test(cmd.text.trim()) && !cmd.images?.length;
			if (cmd.type === "prompt") {
				if (isBareRestartPrompt) {
					const guarded = origin !== undefined || cmd.expectedSessionId !== undefined || cmd.expectedHistoryToken !== undefined;
					return await this.restart(guarded ? { expectedSessionId: cmd.expectedSessionId, expectedHistoryToken: cmd.expectedHistoryToken, requireGuard: origin !== undefined } : undefined);
				}
				if (isBareSuspendPrompt) {
					const guarded = origin !== undefined || cmd.expectedSessionId !== undefined || cmd.expectedHistoryToken !== undefined;
					return await this.suspend(guarded ? { expectedSessionId: cmd.expectedSessionId, expectedHistoryToken: cmd.expectedHistoryToken, requireGuard: origin !== undefined } : undefined);
				}
				if (isBareWakePrompt) {
					if (origin !== undefined || cmd.expectedSessionId !== undefined || cmd.expectedHistoryToken !== undefined) {
						this.assertPromptSession(cmd, origin !== undefined);
					}
					await this.ensureStarted();
					return { sessionId: this.record.ompSessionId };
				}
				this.assertPromptSession(cmd, origin !== undefined);
				if (cmd.expectedSessionId === undefined) {
					const intercepted = this.tryWorkspaceCommand(cmd.text, origin);
					if (intercepted) {
						this.inFlightCommands++;
						try { return await intercepted; } finally { this.inFlightCommands--; }
					}
				}
			}
			if (cmd.type === "btw" && (cmd.expectedSessionId !== undefined || cmd.expectedHistoryToken !== undefined)) {
				this.assertPromptSession({ type: "prompt", text: `/btw ${cmd.question}`, expectedSessionId: cmd.expectedSessionId, expectedHistoryToken: cmd.expectedHistoryToken }, false);
			}
			if (cmd.type === "older_messages") return this.olderMessages(cmd.before, cmd.limit);
			if (cmd.type === "tool_detail") return this.toolDetail(cmd.toolCallId);
			// session_start hooks may be waiting for this reply before negotiation can finish.
			if (cmd.type === "ui_response") {
				if (this.client && !this.closed && !this.client.exited) return await this.runCommand(cmd);
				throw new WorkspaceError("Dialog is no longer active.", "ui_already_answered");
			}
			while (this.restartGate) await this.restartGate;
			if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
			if (this.phase === "suspended") throw new WorkspaceError("Session is closed. Wake it first.", "session_suspended");
			await this.ensureStarted();
			if (this.changingHistory) throw new WorkspaceError("Conversation history is changing", "session_busy");
			if (cmd.type === "edit_message" || cmd.type === "resend_message") return await this.runEdit(cmd);
			this.inFlightCommands++;
			try {
				if ((cmd.type === "prompt" || cmd.type === "btw") && cmd.expectedSessionId !== undefined) {
					const guardPrompt = cmd.type === "prompt"
						? cmd
						: { type: "prompt" as const, text: `/btw ${cmd.question}`, expectedSessionId: cmd.expectedSessionId, expectedHistoryToken: cmd.expectedHistoryToken };
					this.assertPromptSession(guardPrompt);
					const state = await this.readNativeState(this.requireClient());
					if (this.nativeIdentityChanged(state.sessionId, state.sessionFile)) this.applyState(state, { emit: true, allowReload: true });
					// A completed local slash handler may have moved the leaf without changing the native ID.
					while (this.localHistoryCheck) await this.localHistoryCheck;
					this.assertPromptSession(guardPrompt);
					if (cmd.type === "prompt") {
						const intercepted = this.tryWorkspaceCommand(cmd.text, origin);
						if (intercepted) return await intercepted;
					}
				}
				return await this.runCommand(cmd, origin);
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
		this.stateTimer = undefined;
		this.canvas.dispose();
		const client = this.client;
		this.client = null;
		if (client) void this.closeClient(client);
		while (this.closingClient) await this.closingClient;
		// A transfer already handed to omp must commit its destination before the hub flushes on shutdown.
		if (this.restartGate) await this.restartGate;
	}

	private closeClient(client: OmpRpcClient): Promise<RpcExitInfo | null> {
		const run = client.close();
		const prev = this.closingClient;
		const tracked = Promise.allSettled([prev, run]).then(() => {});
		this.closingClient = tracked;
		void tracked.finally(() => {
			if (this.closingClient === tracked) this.closingClient = null;
		});
		return run;
	}

	private resetRuntimeState(): void {
		this.admittedPrompts.clear();
		this.extensionCommandId = undefined;
		this.streaming = null;
		this.runningTools.clear();
		this.agentActive = false;
		this.compacting = false;
		this.runStartedAt = undefined;
		this.lastProgressAt = undefined;
		if (this.pendingUi.size > 0) {
			this.pendingUi.clear();
			this.emitEvent({ kind: "ui_pending", pendingUi: [] });
		}
	}

	private touchProgress(startRun = false): void {
		const now = Date.now();
		if (startRun && this.runStartedAt === undefined) this.runStartedAt = now;
		this.lastProgressAt = now;
	}

	private maybeClearRunTelemetry(): void {
		const st = this.deriveStatus();
		if (st !== "running" && st !== "waiting") {
			this.runStartedAt = undefined;
			this.lastProgressAt = undefined;
		}
	}

	// -- spawning ---------------------------------------------------------------

	async ensureStarted(): Promise<void> {
		while (this.restartGate) await this.restartGate;
		if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
		if (this.startPromise) return this.startPromise;
		if (this.phase === "ready" && this.client && !this.client.exited) return;
		if (this.record.identityUnconfirmed) throw new WorkspaceError("Native identity was lost after branching. Resume the saved branch separately.", "stale_session");
		const run = this.spawn().finally(() => {
			if (this.startPromise === run) this.startPromise = null;
		});
		this.startPromise = run;
		return run;
	}

	private async spawn(): Promise<void> {
		while (this.closingClient) await this.closingClient;
		if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
		const wasError = this.phase === "error";
		const wasSuspended = this.phase === "suspended" || this.record.suspended === true;
		this.phase = "starting";
		this.lastError = undefined;
		this.hooks.notifyChanged();
		const args = this.record.ephemeral
			? ["--mode", "rpc-ui", "--no-session", "--cwd", this.record.cwd]
			: ["--mode", "rpc-ui", "--session-id", this.record.ompSessionId, "--cwd", this.record.cwd];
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
			// Lets tools inside the session (e.g. `omp-ws-ctl`) recognize the session they run in.
			env: { ...this.hooks.env, OMP_WS_SESSION_ID: this.id },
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
			// Pipeline independent startup requests to minimize IPC round-trip latency.
			this.btw = [];
			await Promise.all([
				client.request({ type: "set_event_filter", events: null, messageUpdates: "delta" }),
				client.request({ type: "set_ask_dialog", enabled: true }).catch((err: unknown) => {
					if (!(err instanceof RpcError) || client.exited) throw err;
					this.hooks.log("warn", "omp ask dialog unavailable; using select/editor dialogs");
				}),
				client.request({ type: "set_subagent_subscription", level: "progress" }),
				client.sendHostTools(),
				client.request({ type: "get_state" }, { onData: data => {
					if (this.client === client) this.applyState(data, { emit: false, allowReload: false });
				} }),
				client.request({ type: "get_available_commands" }, { onData: data => {
					if (this.client === client && isRecord(data) && Array.isArray(data.commands)) {
						this.commands = data.commands.filter((c): c is SlashCommandInfo => isRecord(c) && typeof c.name === "string");
					}
				} }),
				client.request({ type: "get_subagents" }, { onData: data => {
					if (this.client === client && isRecord(data) && Array.isArray(data.subagents)) {
						this.subagents = data.subagents.filter((s): s is SubagentInfo => isRecord(s) && typeof s.id === "string");
					}
				} }),
				client.request({ type: "get_btw_history" }, { onData: data => {
					if (this.client === client && isRecord(data) && Array.isArray(data.records)) this.btw = data.records.filter(isBtwRecord);
				} }).catch((err: unknown) => {
					if (!(err instanceof RpcError) || client.exited) throw err;
					if (!/unknown command/i.test(err.message) && err.code !== "unknown_command") {
						this.hooks.log("warn", `get_btw_history failed during startup: ${err.message}`);
					}
					return null;
				}),
			]);
			const loaded = await this.loadHistory(undefined, wasSuspended);
			if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
			if (this.client !== client || client.exited) throw new RpcError("omp exited during startup", "process_exited");
			if (!loaded && this.record.historyPending) {
				if (!await this.loadHistory(undefined, wasSuspended) || this.client !== client || client.exited) {
					throw new RpcError("omp exited during startup", "process_exited");
				}
			}
			this.phase = "ready";
			this.fresh = false;
			delete this.record.launchPending;
			delete this.record.suspended;
			this.hooks.notifyChanged();
			if (wasError && !wasSuspended) this.emitEvent({ kind: "history" });
		} catch (err) {
			const msg = errorMessage(err);
			if (this.client === client) this.client = null;
			void this.closeClient(client);
			if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
			if (wasSuspended) {
				this.phase = "suspended";
				this.record.suspended = true;
			} else {
				this.phase = "error";
			}
			this.resetRuntimeState();
			this.lastError = msg;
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
		this.resetRuntimeState();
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
		// Rows read across a compaction may predate it: they count as read before it.
		const readEpoch = this.contextEpoch;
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
			this.installHistory(rows, true, readEpoch);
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

	private installHistory(rows: DisplayMessage[], synced = true, readEpoch = this.contextEpoch): void {
		this.openedEdits.clear();
		this.shownEpoch = readEpoch;
		this.lastEditLeaf = undefined;
		this.transcript = rows;
		if (rows.length) delete this.record.unwritten;
		this.historySynced = synced;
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
				this.touchProgress(true);
				this.applyMessageUpdate(frame);
				this.forward(frame);
				return;
			case "message_end":
				this.touchProgress();
				this.commitMessage(frame);
				return;
			case "message_start": {
				this.touchProgress(true);
				const message = frame.message;
				const messageId = typeof frame.messageId === "string" ? frame.messageId : "";
				if (messageId && isRecord(message) && message.role === "assistant" && Array.isArray(message.content) && this.streaming?.messageId !== messageId) {
					this.streaming = { messageId, message: structuredClone({ ...message, role: "assistant", content: message.content }) };
				}
				this.forward(frame);
				return;
			}
			case "tool_execution_start": {
				this.touchProgress(true);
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
				this.touchProgress(true);
				const slimmed = slimFrame(frame);
				const toolCallId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
				const tool = this.runningTools.get(toolCallId);
				if (tool) tool.partial = slimmed.partialResult;
				this.emitEvent({ kind: "omp", frame: slimmed });
				return;
			}
			case "tool_execution_end": {
				this.touchProgress();
				const toolCallId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
				this.runningTools.delete(toolCallId);
				this.forward(frame);
				const toolName = typeof frame.toolName === "string" ? frame.toolName : "";
				if (toolName.toLowerCase().includes("todo")) this.scheduleStateRefresh();
				this.maybeClearRunTelemetry();
				this.hooks.notifyChanged();
				return;
			}
			case "agent_start":
				this.agentActive = true;
				this.touchProgress(true);
				this.forward(frame);
				this.hooks.notifyChanged();
				return;
			case "agent_end":
				if (frame.isTerminal !== false) this.agentActive = false;
				this.touchProgress();
				this.maybeClearRunTelemetry();
				this.forward(frame);
				this.scheduleStateRefresh();
				this.hooks.notifyChanged();
				return;
			case "turn_start":
				this.touchProgress(true);
				this.forward(frame);
				return;
			case "turn_end":
				this.touchProgress();
				this.forward(frame);
				this.scheduleStateRefresh();
				return;
			case "session_settled":
				this.maybeClearRunTelemetry();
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
				this.touchProgress(true);
				this.forward(frame);
				this.hooks.notifyChanged();
				return;
			case "auto_compaction_end":
			case "manual_compaction_end":
				this.compacting = false;
				// A completed compaction or shake (which elides finished replies, with no result; even one that then
				// reports falling short of its target has already rewritten) changes the native context.
				if ((isRecord(frame.result) || frame.action === "shake") && frame.aborted !== true && frame.skipped !== true) this.contextEpoch++;
				this.touchProgress();
				this.maybeClearRunTelemetry();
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
			case "tool_stream_update":
			case "subagent_progress":
				this.touchProgress(true);
				this.forward(frame);
				return;
			case "subagent_lifecycle":
				this.touchProgress(true);
				this.forward(frame);
				void this.refreshSubagents();
				return;
			case "btw_record": {
				if (isBtwRecord(frame.record)) {
					this.upsertBtwRecord(frame.record);
					this.emitEvent({ kind: "btw_record", record: frame.record });
				}
				return;
			}
			case "btw_delta": {
				if (typeof frame.recordId === "string" && typeof frame.delta === "string") {
					this.applyBtwDelta(frame.recordId, frame.delta);
					this.emitEvent({ kind: "btw_delta", recordId: frame.recordId, delta: frame.delta });
				}
				return;
			}
			default:
				this.forward(frame);
		}
	}

	private upsertBtwRecord(record: BtwHistoryRecord): void {
		const copy = structuredClone(record);
		const idx = this.btw.findIndex(r => r.id === copy.id);
		if (idx >= 0) this.btw.splice(idx, 1);
		this.btw.unshift(copy);
	}

	private applyBtwDelta(recordId: string, delta: string): void {
		const rec = this.btw.find(r => r.id === recordId);
		if (!rec) return;
		const target = rec.followUps?.length ? rec.followUps[rec.followUps.length - 1]! : rec;
		target.answer += delta;
		target.updatedAt = Date.now();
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
		delete this.record.unwritten;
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
		this.installHistory([], false);
		this.subagents = [];
		this.btw = [];
		this.emitEvent({ kind: "reset" });
		this.hooks.notifyChanged();
	}

	private finishHistoryRecovery(): void {
		// A guard captured while the actual path was unknown must never authorize input into the recovered path.
		this.historyToken = crypto.randomUUID();
		delete this.record.historyPending;
		this.hooks.notifyChanged();
		// Startup reads the sidecar in its RPC pipeline. In-place recovery needs a fresh read
		// after rotating the token, including after /clear and edited-message navigation.
		if (this.phase === "ready") void this.refreshBtwHistory();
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
			delete this.record.unwritten;
			this.invalidateHistory();
			if (opts.allowReload) {
				void this.reloadHistory();
				void this.refreshSubagents();
			}
		}
		this.state = slim;
		if (slim.isStreaming || slim.isCompacting || slim.isSettled === false) {
			if (this.runStartedAt === undefined) this.touchProgress(true);
		} else {
			this.maybeClearRunTelemetry();
		}
		if (opts.emit) this.emitEvent({ kind: "state", state: slim });
		this.hooks.notifyChanged();
	}

	private async refreshBtwHistory(): Promise<void> {
		const client = this.client;
		if (!client || client.exited) return;
		const epoch = this.historyToken;
		try {
			await client.request({ type: "get_btw_history" }, { onData: data => {
				if (client === this.client && epoch === this.historyToken && isRecord(data) && Array.isArray(data.records)) {
					this.btw = data.records.filter(isBtwRecord);
					this.emitEvent({ kind: "btw_history", records: this.btw });
				}
			} });
		} catch (err) {
			if (!(err instanceof RpcError) || (!/unknown command/i.test(err.message) && err.code !== "unknown_command")) {
				this.hooks.log("warn", `get_btw_history refresh failed: ${errorMessage(err)}`);
			}
		}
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
			case "suspended":
				return "suspended";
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
		if (this.record.ephemeral) return "Temp chat";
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

	private toolDetail(toolCallId: string): { args?: Record<string, unknown>; result?: AgentMessage } {
		let args: Record<string, unknown> | undefined;
		let result: AgentMessage | undefined;
		for (let i = this.transcript.length - 1; i >= 0 && (args === undefined || result === undefined); i--) {
			const message = this.transcript[i]!.message;
			if (result === undefined && message.role === "toolResult" && message.toolCallId === toolCallId) {
				// The browser renders only the text; images and details stay out of the reply like the wire projection.
				const { details: _details, ...rest } = message;
				result = Array.isArray(message.content) ? { ...rest, content: message.content.filter(block => !isRecord(block) || block.type !== "image") } as AgentMessage : rest as AgentMessage;
			} else if (args === undefined && message.role === "assistant" && Array.isArray(message.content)) {
				const call = message.content.find(block => isRecord(block) && block.type === "toolCall" && block.id === toolCallId);
				if (isRecord(call) && isRecord(call.arguments)) args = call.arguments;
			}
		}
		if (args === undefined && result === undefined) throw new WorkspaceError("This tool call is no longer in the loaded conversation.", "not_found");
		return { ...(args ? { args } : {}), ...(result ? { result } : {}) };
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
		if (editing && (token === "clear" || token === "queue" || /^(?:restart|sleep|suspend|wake|temp|tmp|scratch|done|discard)$/i.test(token) || this.hooks.resolveWorkspaceCommand(token))) {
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

	private assertIdle(message: string, state?: SlimState | null): void {
		const q = state?.queuedMessages;
		const reasons: string[] = [];
		if (this.extensionCommandId) reasons.push("a native extension command is still running");
		if (this.inFlightCommands) reasons.push("another command is still in progress");
		if (this.admittedPrompts.size) reasons.push("a submitted prompt has not finished");
		if (this.agentActive || state?.isStreaming) reasons.push("the agent is running");
		if (this.compacting || state?.isCompacting) reasons.push("context compaction is running");
		if (this.runningTools.size) reasons.push(`tool ${[...new Set([...this.runningTools.values()].map(tool => tool.toolName || "call"))].join(", ")} is running`);
		if (this.pendingUi.size) reasons.push("a dialog is waiting for an answer");
		if (q?.steering.length || q?.followUp.length) reasons.push("queued messages are waiting");
		if (state?.hasPendingAsyncWork) reasons.push("background jobs, subagents or peer messages can still wake the session");
		if (state?.isSettled === false && !reasons.length) reasons.push("omp has not settled the session yet");
		if (!reasons.length) return;
		const detail = `(${reasons.join("; ")})`;
		throw new WorkspaceError(message.endsWith(".") ? `${message.slice(0, -1)} ${detail}.` : `${message} ${detail}`, "session_busy");
	}

	private assertResendIdle(state?: SlimState | null): void {
		this.assertIdle("Sending an edited message requires a settled session with no pending input", state);
	}

	private hasRunningBtw(): boolean {
		return this.btw.some(r => (r.followUps?.length ? r.followUps[r.followUps.length - 1]!.status : r.status) === "running");
	}

	private hideBtw(recordId: unknown, hidden: unknown): { hidden: string[] } {
		if (typeof recordId !== "string" || !recordId || typeof hidden !== "boolean") throw new WorkspaceError("Invalid side question", "invalid_command");
		const rec = this.btw.find(r => r.id === recordId);
		if (hidden && rec && (rec.followUps?.length ? rec.followUps[rec.followUps.length - 1]!.status : rec.status) === "running") {
			throw new WorkspaceError("Stop this side question before hiding it.", "session_busy");
		}
		const ids = new Set(this.record.hiddenBtw);
		if (hidden) ids.add(recordId);
		else ids.delete(recordId);
		if (ids.size) this.record.hiddenBtw = [...ids];
		else delete this.record.hiddenBtw;
		this.hooks.notifyChanged();
		const list = this.record.hiddenBtw ?? [];
		this.emitEvent({ kind: "btw_hidden", ids: list });
		return { hidden: list };
	}

	private setFolded(folded: unknown): { folded: boolean } {
		if (typeof folded !== "boolean") throw new WorkspaceError("Invalid fold state", "invalid_command");
		if (folded) this.record.folded = true;
		else delete this.record.folded;
		this.hooks.notifyChanged();
		return { folded };
	}

	private assertRestartIdle(state?: SlimState | null): void {
		this.assertIdle("Wait for the session to finish or stop it before restarting.", state);
		if (this.hasRunningBtw()) throw new WorkspaceError("Stop the active /btw side question before restarting.", "session_busy");
	}

	private assertSuspendIdle(state?: SlimState | null): void {
		this.assertIdle("Wait for the session to finish or stop it before closing the process.", state);
		if (this.hasRunningBtw()) throw new WorkspaceError("Stop the active /btw side question before closing the process.", "session_busy");
	}

	private async suspend(guard?: { expectedSessionId?: string; expectedHistoryToken?: string; requireGuard: boolean }): Promise<{ suspended: true; warning?: string }> {
		if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
		if (this.record.ephemeral) throw new WorkspaceError("Ephemeral sessions cannot be suspended — delete when finished.", "unsupported_command");
		if (guard) this.assertPromptSession({ type: "prompt", text: "/sleep", expectedSessionId: guard.expectedSessionId, expectedHistoryToken: guard.expectedHistoryToken }, guard.requireGuard);
		if (this.phase === "suspended" && !this.client && !this.startPromise && !this.restartGate && !this.changingHistory) {
			return { suspended: true };
		}
		if (this.changingHistory || this.startPromise || this.restartGate || this.phase === "starting") {
			throw new WorkspaceError("Session is busy or starting.", "session_busy");
		}
		if (this.client && !this.client.exited) this.assertSuspendIdle();
		this.changingHistory = true;
		const { promise: gate, resolve: releaseGate } = Promise.withResolvers<void>();
		this.restartGate = gate;
		const clearGate = () => {
			if (this.restartGate === gate) {
				this.restartGate = null;
				releaseGate();
			}
		};
		try {
			while (this.localHistoryCheck) await this.localHistoryCheck;
			if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
			if (guard) this.assertPromptSession({ type: "prompt", text: "/sleep", expectedSessionId: guard.expectedSessionId, expectedHistoryToken: guard.expectedHistoryToken }, guard.requireGuard);
			const preflightClient = this.client && !this.client.exited ? this.client : null;
			let latestState: (SlimState & { sessionId: string }) | undefined;
			let identityChanged = false;
			if (preflightClient) {
				this.assertSuspendIdle();
				try {
					latestState = await this.readNativeState(preflightClient);
				} catch (err) {
					if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
					if (preflightClient === this.client && !preflightClient.exited) throw err;
				}
				if (latestState) {
					if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
					this.assertSuspendIdle(latestState);
					if (this.nativeIdentityChanged(latestState.sessionId, latestState.sessionFile)) {
						if (guard) {
							this.applyState(latestState, { emit: true, allowReload: true });
							this.assertPromptSession({ type: "prompt", text: "/sleep", expectedSessionId: guard.expectedSessionId, expectedHistoryToken: guard.expectedHistoryToken }, guard.requireGuard);
						} else {
							identityChanged = true;
							this.smallNativeHistory = false;
							this.record.ompSessionId = latestState.sessionId;
						}
					}
				}
			}
			const oldClient = preflightClient && this.client === preflightClient && !preflightClient.exited ? preflightClient : null;
			if (oldClient) this.client = null;
			clearTimeout(this.stateTimer);
			this.stateTimer = undefined;
			this.resetRuntimeState();
			let warning: string | undefined;
			if (oldClient) {
				const shutdownErrors: string[] = [];
				const offFrame = oldClient.onFrame(frame => {
					if (frame.type === "error" || (frame.type === "notice" && frame.level === "error")) {
						const msg = typeof frame.message === "string" ? frame.message : typeof frame.error === "string" ? frame.error : "";
						shutdownErrors.push(msg || JSON.stringify(frame));
					} else if (frame.type === "response" && frame.success === false) {
						const msg = typeof frame.error === "string" ? frame.error : "";
						shutdownErrors.push(msg || JSON.stringify(frame));
					}
				});
				let exitInfo: RpcExitInfo | null;
				try {
					exitInfo = await this.closeClient(oldClient);
				} finally {
					offFrame();
				}
				if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
				if (exitInfo?.forced || (exitInfo !== null && exitInfo.code !== 0) || shutdownErrors.length > 0) {
					const reason = shutdownErrors.length > 0
						? shutdownErrors.join("; ")
						: exitInfo?.forced
							? "omp did not exit cleanly and was terminated"
							: `omp exited with code ${exitInfo?.code ?? "?"}`;
					const tail = exitInfo?.stderrTail ? `\n${exitInfo.stderrTail}` : "";
					warning = `Process stopped with errors (${reason})${tail}`;
				}
			}
			if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
			this.phase = "suspended";
			this.record.suspended = true;
			this.lastError = undefined;
			this.subagents = [];
			this.openedEdits.clear();
			this.lastEditLeaf = undefined;
			this.historySynced = false;
			this.historyToken = crypto.randomUUID();
			if (identityChanged) {
				this.transcript = [];
				this.firstUserText = undefined;
				this.state = null;
				this.btw = [];
			} else if (latestState) {
				this.state = {
					...latestState,
					isStreaming: false,
					isCompacting: false,
					isSettled: true,
					hasPendingAsyncWork: false,
					queuedMessages: { steering: [], followUp: [] },
				};
			} else if (this.state) {
				this.state = {
					...this.state,
					isStreaming: false,
					isCompacting: false,
					isSettled: true,
					hasPendingAsyncWork: false,
					queuedMessages: { steering: [], followUp: [] },
				};
			}
			this.hooks.notifyChanged();
			await this.hooks.flushPersist?.();
			if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
			if (identityChanged) this.emitEvent({ kind: "reset" });
			else this.emitEvent({ kind: "summary", summary: this.summary() });
			if (warning) {
				this.emitEvent({ kind: "notice", level: "warning", message: warning });
			} else if (oldClient) {
				this.emitEvent({ kind: "notice", level: "info", message: "Session closed (process stopped; kept in sidebar)." });
			}
			return warning ? { suspended: true, warning } : { suspended: true };
		} finally {
			clearGate();
			this.changingHistory = false;
		}
	}
	private async restart(guard?: { expectedSessionId?: string; expectedHistoryToken?: string; requireGuard: boolean }, moveTo?: string): Promise<{ sessionId: string }> {
		if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
		if (this.record.ephemeral) throw new WorkspaceError("Ephemeral sessions cannot be restarted in place — open a new temp chat instead.", "unsupported_command");
		if (this.record.identityUnconfirmed) throw new WorkspaceError("Native identity was lost after branching. Resume the saved branch separately.", "stale_session");
		const checkGuard = () => {
			if (!guard) return;
			// Moving a parked, identified conversation back out of a broken project must not
			// require successfully starting it there. No input is admitted by this exception.
			if (moveTo !== undefined && !this.client && this.record.historyPending &&
				guard.expectedSessionId === this.record.ompSessionId && guard.expectedHistoryToken === this.historyToken) return;
			this.assertPromptSession({ type: "prompt", text: "/restart", expectedSessionId: guard.expectedSessionId, expectedHistoryToken: guard.expectedHistoryToken }, guard.requireGuard);
		};
		checkGuard();
		if (this.changingHistory || this.startPromise || this.restartGate || this.phase === "starting") {
			throw new WorkspaceError("Session is already restarting or busy.", "session_busy");
		}
		if (this.client && !this.client.exited) this.assertRestartIdle();
		this.changingHistory = true;
		const { promise: gate, resolve: releaseGate } = Promise.withResolvers<void>();
		this.restartGate = gate;
		const clearGate = () => {
			if (this.restartGate === gate) {
				this.restartGate = null;
				releaseGate();
			}
		};
		try {
			while (this.localHistoryCheck) await this.localHistoryCheck;
			if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
			const target = moveTo === undefined ? undefined : await moveDestination(moveTo, this.record.cwd);
			if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
			checkGuard();
			const preflightClient = this.client && !this.client.exited ? this.client : null;
			if (preflightClient) {
				this.assertRestartIdle();
				let state: (SlimState & { sessionId: string }) | undefined;
				try {
					state = await this.readNativeState(preflightClient);
				} catch (err) {
					if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
					if (preflightClient === this.client && !preflightClient.exited) throw err;
				}
				if (state) {
					if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
					this.assertRestartIdle(state);
					if (this.nativeIdentityChanged(state.sessionId, state.sessionFile)) {
						if (guard) {
							this.applyState(state, { emit: true, allowReload: true });
							this.assertPromptSession({ type: "prompt", text: "/restart", expectedSessionId: guard.expectedSessionId, expectedHistoryToken: guard.expectedHistoryToken }, guard.requireGuard);
						} else {
							this.smallNativeHistory = false;
							this.record.ompSessionId = state.sessionId;
						}
					}
				}
			}
			const oldClient = preflightClient && this.client === preflightClient && !preflightClient.exited ? preflightClient : null;
			if (oldClient) this.client = null;
			clearTimeout(this.stateTimer);
			this.stateTimer = undefined;
			if (target && !oldClient) {
				// No process to restart: do not wake dormant or suspended conversations.
				await this.moveHistory(target);
				return { sessionId: this.record.ompSessionId };
			}
			this.phase = "starting";
			this.lastError = undefined;
			this.resetRuntimeState();
			const restartRun = (async () => {
				if (oldClient) {
					const shutdownErrors: string[] = [];
					const offFrame = oldClient.onFrame(frame => {
						if (frame.type === "error" || (frame.type === "notice" && frame.level === "error")) {
							const msg = typeof frame.message === "string" ? frame.message : typeof frame.error === "string" ? frame.error : "";
							shutdownErrors.push(msg || JSON.stringify(frame));
						} else if (frame.type === "response" && frame.success === false) {
							const msg = typeof frame.error === "string" ? frame.error : "";
							shutdownErrors.push(msg || JSON.stringify(frame));
						}
					});
					let exitInfo: RpcExitInfo | null;
					try {
						exitInfo = await this.closeClient(oldClient);
					} finally {
						offFrame();
					}
					if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
					if (exitInfo?.forced || (exitInfo !== null && exitInfo.code !== 0) || (target && shutdownErrors.length)) {
						const reason = shutdownErrors.length > 0
							? shutdownErrors.join("; ")
							: exitInfo?.forced
								? "omp did not exit cleanly before restart (terminated)"
								: `omp exited with code ${exitInfo?.code ?? "?"} before restart`;
						const tail = exitInfo?.stderrTail ? `\n${exitInfo.stderrTail}` : "";
						const detail = `Failed to stop omp cleanly: ${reason}${tail}`;
						this.phase = "error";
						this.lastError = detail;
						this.hooks.notifyChanged();
						this.emitEvent({ kind: "notice", level: "error", message: detail });
						throw new WorkspaceError(detail, "restart_failed");
					}
					if (shutdownErrors.length > 0) {
						this.emitEvent({ kind: "notice", level: "warning", message: `omp reported an error before exiting: ${shutdownErrors.join("; ")}` });
					}
				}
				if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
				if (target) {
					try {
						await this.moveHistory(target);
					} catch (err) {
						this.phase = "error";
						this.lastError = errorMessage(err);
						this.hooks.notifyChanged();
						throw err;
					}
					clearGate();
					this.invalidateHistory();
				}
				await this.spawn();
			})().finally(() => {
				if (this.startPromise === restartRun) this.startPromise = null;
			});
			this.startPromise = restartRun;
			if (!target) {
				clearGate();
				this.invalidateHistory();
			}
			try {
				await restartRun;
			} catch (err) {
				if (target && this.record.cwd === target && !this.closed && err instanceof WorkspaceError && err.code === "spawn_failed") {
					throw new WorkspaceError(`Moved to ${target}, but could not restart. ${errorMessage(err)}`, "spawn_failed");
				}
				throw err;
			}
			if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
			this.emitEvent({ kind: "notice", level: "info", message: "Session restarted." });
			return { sessionId: this.record.ompSessionId };
		} finally {
			clearGate();
			this.changingHistory = false;
		}
	}

	private async moveHistory(target: string): Promise<void> {
		const { ompSessionId, cwd, unwritten } = this.record;
		this.record.movingTo = target;
		try {
			await this.hooks.flushPersist?.(true);
			if (this.closed) throw new WorkspaceError("Session is closed", "session_closed");
			const transferred = await this.hooks.store.move(ompSessionId, cwd, target, this.state?.sessionFile, unwritten === true);
			if (transferred) delete this.record.unwritten;
			this.record.cwd = target;
		} finally {
			delete this.record.movingTo;
			this.hooks.notifyChanged();
		}
		this.historyToken = crypto.randomUUID();
		this.openedEdits.clear();
		if (this.state) delete this.state.sessionFile;
		try {
			await this.hooks.flushPersist?.(true);
		} catch (err) {
			throw new WorkspaceError(`Moved to ${target}, but workspace state could not be saved: ${errorMessage(err)}`, "persist_failed");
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
			// The navigation proof compares the moved context with the live context before the move. The shown
			// rows are that context unless a compaction rewrote it since they were read: then read it, and find
			// the target in it. Absent (or not alone) there, only a crossed compaction can still prove the move.
			let proofSource = sourceTranscript, proofCut = row.index, abandoned: DisplayMessage[] | undefined;
			if (this.shownEpoch !== this.contextEpoch) {
				const readEpoch = this.contextEpoch;
				let live: DisplayMessage[] | undefined;
				if (!await this.loadHistory(rows => { live = rows; }) || !live || this.contextEpoch !== readEpoch) throw staleSelection();
				const found = live.flatMap((r, i) => sameContextItem(r, row) ? [i] : []);
				if (found.length === 1) {
					proofSource = live;
					proofCut = found[0]!;
					// What the user abandons is also what the screen showed after the target.
					abandoned = [...live.slice(proofCut), ...sourceTranscript.slice(row.index)];
				} else if (history.compactedAfter(source.entryId)) {
					// The whole live context lies past the target (its summary included): none of it may come back.
					abandoned = [...live, ...sourceTranscript.slice(row.index)];
				} else throw staleSelection();
			}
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
				throw new WorkspaceError(`Could not confirm tree navigation: ${errorMessage(err)}. Inspect the active path before continuing.`, "rewind_unknown");
			}
			if (!isRecord(data) || typeof data.cancelled !== "boolean") {
				throw new WorkspaceError("Unreadable tree navigation result. Inspect the active path before continuing.", "rewind_unknown");
			}
			if (data.cancelled) return { status: "cancelled" };
			try {
				const current = await this.readNativeState(client);
				if (current.sessionId !== sourceSessionId || current.sessionFile !== state.sessionFile) throw staleSelection();
				this.applyState(current, { emit: true, allowReload: false });
				this.assertResendIdle(current);
				const pendingRows = this.transcript, pendingLength = pendingRows.length;
				const readEpoch = this.contextEpoch;
				let checkedRows: DisplayMessage[] | undefined;
				if (!await this.loadHistory(rows => { checkedRows = rows; }) || !checkedRows) throw staleSelection();
				const rows = checkedRows, count = rows.length;
				// Recheck after paging: a hook can have started work or switched files during the reload.
				const final = await this.readNativeState(client);
				if (final.sessionId !== sourceSessionId || final.sessionFile !== state.sessionFile) throw staleSelection();
				const verify = (since?: string) => client.request({ type: "get_entries", since }, { onData: data => {
					if (this.client !== client || this.transcript !== pendingRows || pendingRows.length !== pendingLength || this.contextEpoch !== readEpoch) throw staleSelection();
					this.assertResendIdle(final);
					const restored = new NativeHistory(data, since);
					if (!restored.verifyNavigationFrom(history, source.entryId, proofSource, proofCut, rows, abandoned)) return;
					this.rpcPromptCommand(cmd.text, true);
					this.lastError = undefined;
					// Install on the last proof response, before any following native event can be delivered.
					this.installHistory(rows, true, readEpoch);
					this.finishHistoryRecovery();
					this.emitEvent({ kind: "history" });
				} });
				await verify(history.cursor);
				if (this.transcript === pendingRows) await verify(); // compaction / native error sanitization: reread real ancestors
				// A compaction since the read would send the prompt into a context nobody proved.
				if (this.transcript !== rows || rows.length !== count || this.contextEpoch !== readEpoch) throw staleSelection();
				this.assertResendIdle(final);
				this.rpcPromptCommand(cmd.text, true);
				void this.refreshSubagents();
			} catch (err) {
				const reason = err instanceof WorkspaceError && err.code === "stale_rewind"
					? "The restored branch or its messages could not be verified."
					: errorMessage(err);
				const historyError = `Tree navigation completed, but the edit was not sent: ${reason}`;
				this.lastError = historyError;
				this.invalidateHistory();
				this.emitEvent({ kind: "notice", level: "warning", message: historyError });
				this.hooks.notifyChanged();
				return { status: "not_sent", reason };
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

	private async runCommand(cmd: Exclude<ClientCommand, EditCommand | { type: "restart" | "move" | "suspend" | "wake" }>, origin?: CommandOrigin): Promise<unknown> {
		const client = this.requireClient();
		switch (cmd.type) {
			case "reload_history": {
				const state = await this.readNativeState(client);
				this.applyState(state, { emit: true, allowReload: false });
				const recovering = this.record.historyPending;
				if (!await this.loadHistory()) throw staleSelection();
				this.lastError = undefined;
				this.hooks.notifyChanged();
				this.emitEvent({ kind: "history" });
				void this.refreshSubagents();
				if (!recovering) void this.refreshBtwHistory();
				return { sessionId: state.sessionId, historyToken: this.historyToken };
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
				const btwMatch = /^\/btw(?:\s+([\s\S]*))?$/i.exec(trimmed);
				if (btwMatch && !cmd.images?.length) {
					if (origin?.kind === "feishu") throw new WorkspaceError("Side questions (/btw) are only available in the web workspace.", "unsupported_origin");
					const question = (btwMatch[1] ?? "").trim();
					if (!question) throw new WorkspaceError("Enter a question after /btw.", "invalid_message");
					return await client.request({ type: "btw", question });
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
				const prompt = client.prepareRequest(payload);
				let admission: unknown;
				try {
					admission = await this.dispatchPrompt(client, prompt, command?.source === "extension");
				} catch (err) {
					if (err instanceof WorkspaceError || (err instanceof RpcError && err.command === "prompt")) throw err;
					throw new WorkspaceError(`Prompt delivery is unknown: ${errorMessage(err)}. Check the conversation before resending.`, "prompt_unknown");
				}
				// Subscribers correlate the native prompt_result, not a possibly rewritten transcript row.
				return { ...(isRecord(admission) ? admission : {}), promptId: prompt.id };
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
			case "btw": {
				const question = cmd.question.trim();
				if (!question) throw new WorkspaceError("Enter a question for /btw.", "invalid_message");
				const payload: JsonRecord = { type: "btw", question };
				if (cmd.recordId !== undefined) payload.recordId = cmd.recordId;
				return await client.request(payload);
			}
			case "btw_cancel": {
				const payload: JsonRecord = { type: "btw_cancel" };
				if (cmd.recordId !== undefined) payload.recordId = cmd.recordId;
				return await client.request(payload);
			}
			case "older_messages":
				// handled before spawn in command(); kept for exhaustiveness
				return this.olderMessages(cmd.before, cmd.limit);
			case "tool_detail":
				return this.toolDetail(cmd.toolCallId);
			case "btw_hide":
				// handled before spawn in command(); kept for exhaustiveness
				return this.hideBtw(cmd.recordId, cmd.hidden);
			case "fold":
				// handled before spawn in command(); kept for exhaustiveness
				return this.setFolded(cmd.folded);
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
