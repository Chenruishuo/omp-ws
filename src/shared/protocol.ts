// Contract between the omp-ws server, the browser client and the Feishu bridge.
// Browser <-> server traffic is JSON over one WebSocket (`/ws`) plus the REST
// routes listed in docs/ARCHITECTURE.md. omp itself is driven over
// `omp --mode rpc-ui` (see omp://rpc.md); its frames are forwarded mostly as-is.

// ---------------------------------------------------------------------------
// omp wire subset (open records: unknown keys are kept and must be tolerated)
// ---------------------------------------------------------------------------

export interface TextContent {
	type: "text";
	text: string;
	[k: string]: unknown;
}
export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	[k: string]: unknown;
}
export interface ImageContent {
	type: "image";
	mimeType: string;
	data: string; // base64
	[k: string]: unknown;
}
export interface ToolCallContent {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	[k: string]: unknown;
}
export type ContentBlock = TextContent | ThinkingContent | ImageContent | ToolCallContent | { type: string; [k: string]: unknown };

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost?: { total: number; [k: string]: number };
}

export interface UserMessage {
	role: "user";
	content: string | ContentBlock[];
	attribution?: "user" | "agent" | string;
	timestamp?: number;
	[k: string]: unknown;
}
export interface AssistantMessage {
	role: "assistant";
	content: ContentBlock[];
	provider?: string;
	model?: string;
	usage?: Usage;
	stopReason?: "stop" | "toolUse" | "error" | "aborted" | "length" | string;
	errorMessage?: string;
	timestamp?: number;
	duration?: number;
	[k: string]: unknown;
}
export interface ToolResultMessage {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: ContentBlock[];
	details?: unknown;
	isError?: boolean;
	timestamp?: number;
	[k: string]: unknown;
}
/** Any other role omp emits (bashExecution, custom, compactionSummary, ...). Render generically. */
export interface OtherMessage {
	role: string;
	[k: string]: unknown;
}
export type AgentMessage = UserMessage | AssistantMessage | ToolResultMessage | OtherMessage;

/** `assistantMessageEvent` of a `message_update` frame in `messageUpdates: "delta"` mode. */
export type AssistantDeltaEvent =
	| { type: "start"; message: AssistantMessage }
	| { type: "text_start" | "thinking_start" | "toolcall_start"; contentIndex: number; block: ContentBlock }
	| { type: "text_delta" | "thinking_delta" | "toolcall_delta"; contentIndex: number; delta: string }
	| { type: "text_end" | "thinking_end"; contentIndex: number; content: string; block: ContentBlock }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCallContent }
	| { type: "image_end"; contentIndex: number; content: ImageContent }
	| { type: string; contentIndex?: number; [k: string]: unknown };

/**
 * Any outbound omp frame that is not a `response`, `ready`, `rpc_chunk`,
 * `host_tool_*` or `host_uri_*` frame: session events (`agent_start`,
 * `message_update`, `tool_execution_*`, `queue_update`, ...), `prompt_result`,
 * `session_settled`, `extension_ui_request`, subagent frames, notices.
 * The server sanitizes it with `slimFrame` (src/shared/messages.ts) before forwarding.
 */
export interface OmpFrame {
	type: string;
	[k: string]: unknown;
}

/** Interactive extension UI requests that need an answer (`extension_ui_request`). */
export type UiRequest =
	| { id: string; method: "select"; title: string; options: string[]; optionDetails?: { description?: string }[]; initialIndex?: number; selectionMarker?: "radio" | "checkbox"; checkedIndices?: number[]; markableCount?: number; timeout?: number }
	| { id: string; method: "confirm"; title: string; message?: string; timeout?: number }
	| { id: string; method: "input"; title: string; placeholder?: string; secret?: boolean; timeout?: number }
	| { id: string; method: "editor"; title: string; prefill?: string }
	| { id: string; method: "ask"; questions: { id: string; question: string; header?: string; options: { label: string; description?: string; preview?: string }[]; multi?: boolean; recommended?: number }[]; timeout?: number }
	| { id: string; method: "form"; html: string; timeout?: number };

/** Answer to a UiRequest, i.e. omp's `extension_ui_response` without `type`. */
export type UiResponse =
	| { id: string; value: string }
	| { id: string; confirmed: boolean }
	| { id: string; cancelled: true; timedOut?: boolean }
	| { id: string; answers: { id: string; selectedOptions: string[]; customInput?: string }[] }
	| { id: string; data: Record<string, string | number | string[]> };

export interface TodoPhase {
	name: string;
	tasks: { content: string; status: "pending" | "in_progress" | "completed" | "abandoned" }[];
}

export interface ModelRef {
	provider: string;
	id: string;
}

/** `get_state` minus the heavy `systemPrompt` and `dumpTools` fields. */
export interface SlimState {
	model?: ModelRef & { name?: string; contextWindow?: number; [k: string]: unknown };
	thinkingLevel?: string;
	configuredThinkingLevel?: string;
	thinkingLevels?: string[];
	isStreaming: boolean;
	isCompacting: boolean;
	isSettled?: boolean;
	hasPendingAsyncWork?: boolean;
	sessionId?: string;
	sessionFile?: string;
	sessionName?: string;
	messageCount?: number;
	queuedMessages?: { steering: string[]; followUp: string[] };
	todoPhases?: TodoPhase[];
	contextUsage?: { tokens: number; contextWindow: number; percent: number };
	goal?: unknown;
	tokensPerSecond?: number | null;
	[k: string]: unknown;
}

export interface SubagentInfo {
	id: string;
	status: string; // running | idle | parked | aborted | completed | ...
	[k: string]: unknown;
}

export interface SlashCommandInfo {
	name: string;
	source?: string;
	aliases?: string[];
	description?: string;
	input?: { hint?: string };
}

// ---------------------------------------------------------------------------
// Workspace model
// ---------------------------------------------------------------------------

export type SessionStatus =
	| "dormant" // registered, no omp process yet (spawned lazily on first subscribe/command)
	| "starting" // omp process spawned, not ready
	| "idle" // ready, nothing running, settled
	| "running" // agent streaming / tools running / compacting, or background work pending
	| "waiting" // a UiRequest is pending an answer
	| "exited" // omp process ended unexpectedly; next command respawns it
	| "error"; // failed to start (see `error`)

export interface SessionSummary {
	/** Stable workspace URL key; re-adopting a rewind source can require a distinct ID. */
	id: string;
	/** Current omp session id (changes after /new, /fork, switch inside omp). */
	ompSessionId: string;
	title: string;
	cwd: string;
	preset?: string;
	model?: ModelRef;
	thinkingLevel?: string;
	status: SessionStatus;
	error?: string;
	createdAt: number;
	/** ms epoch of the last user or assistant message. */
	lastActivityAt: number;
	/** ms epoch of the last completed assistant message (for unread dots). */
	lastAssistantAt?: number;
	contextPercent?: number;
	pendingUi: number;
	queued: number;
	/** Feishu chat linked to this session, if any (display only). */
	feishuLinked?: boolean;
}

/** A message in the display transcript. `index` is its position in the full transcript. */
export interface DisplayMessage {
	index: number;
	/** omp `messageId` when the message arrived live; absent for history loaded from disk. */
	messageId?: string;
	/** Opaque server binding for an editable, user-authored row; never use the stream messageId as an entry ID. */
	editKey?: string;
	message: AgentMessage;
}

export interface RunningTool {
	toolCallId: string;
	toolName: string;
	args: unknown;
	/** Latest `partialResult` from `tool_execution_update`, slimmed. */
	partial?: unknown;
	startedAt: number;
}

export interface CanvasInfo {
	version: number;
	title?: string;
	/** Capability URL of the canvas document, e.g. `/canvas/<token>/` (no cookie needed). */
	url: string;
	/** Absolute path of the source file when the canvas follows a file (`canvas_show {path}`). */
	path?: string;
	updatedAt: number;
}

export interface SessionSnapshot {
	summary: SessionSummary;
	/** Tail of the transcript (default last 200). Older ones via `older_messages`. */
	messages: DisplayMessage[];
	hasMore: boolean;
	/** The assistant message currently streaming, rebuilt from deltas. */
	streaming: { messageId: string; message: AssistantMessage } | null;
	runningTools: RunningTool[];
	pendingUi: UiRequest[];
	state: SlimState | null;
	subagents: SubagentInfo[];
	canvas: CanvasInfo | null;
	commands: SlashCommandInfo[];
}

// ---------------------------------------------------------------------------
// Commands (browser -> server via WS `cmd`, Feishu bridge -> SessionHandle.command)
// ---------------------------------------------------------------------------

/** Durable native entry IDs on one session's active path, newest first. */
export interface RewindTargets {
	sourceSessionId: string;
	targets: { entryId: string; role: string; preview: string }[];
}

/** A native commit is not undone by a history refresh failure. Never bind an unidentified draft to a session. */
export type RewindResult = { cancelled: true } | ({ cancelled: false; text?: string; images?: ImageContent[] } & (
	| { sessionId: string; unchanged?: true; historyError?: string }
	| { sessionId?: undefined; unchanged?: undefined; historyError: string }
));

export interface MessageEditSource {
	entryId: string;
	text: string;
	images: ImageContent[];
}

export type ResendResult = { status: "sent" | "cancelled" } | { status: "not_sent"; reason: string };

export type ClientCommand =
	/**
	 * Send user input. Idle: starts a turn. Running: queued as steer by default
	 * (`mode: "followUp"` queues for after the turn). Text `"/queue <x>"` is sent as
	 * a followUp of `<x>`. Workspace commands intercept locally; slash commands
	 * must otherwise be supported by this runtime's RPC command catalog.
	 */
	| { type: "prompt"; text: string; expectedSessionId?: string; images?: ImageContent[]; mode?: "steer" | "followUp" }
	| { type: "abort" }
	/** Esc: withdraw queued input and abort. Result: `{ steering: {text}[], followUp: {text}[] }`. */
	| { type: "abort_and_restore_queue" }
	| { type: "remove_queued"; text: string; queue: "steering" | "followUp" }
	| { type: "promote_queued"; text: string }
	| { type: "ui_response"; response: UiResponse }
	| { type: "set_model"; provider: string; modelId: string; thinkingLevel?: string; role?: string }
	| { type: "set_thinking"; level: string }
	/** Result: omp `get_model_picker` data `{ rows, recent, total }`. */
	| { type: "model_picker"; query?: string; limit?: number }
	| { type: "compact"; instructions?: string }
	| { type: "rewind_targets" }
	| { type: "rewind"; sourceSessionId: string; entryId: string }
	/** Read-only: resolves the displayed row to one durable active entry and returns MessageEditSource. */
	| { type: "edit_message"; sourceSessionId: string; index: number; editKey: string }
	/** Branch before the opened entry, then submit once with its original images. Returns ResendResult. */
	| { type: "resend_message"; sourceSessionId: string; entryId: string; text: string }
	/** Re-read the current native identity and transcript; does not perform a session transition. */
	| { type: "reload_history" }
	| { type: "rename"; name: string }
	/** Result: `{ messages: DisplayMessage[], hasMore: boolean }` — messages with index < `before`, newest last. */
	| { type: "older_messages"; before: number; limit?: number }
	| { type: "steer_subagent"; subagentId: string; message: string }
	| { type: "cancel_subagent"; subagentId: string }
	/** Result: omp `get_subagent_messages` data, messages slimmed. */
	| { type: "subagent_messages"; subagentId: string; fromByte?: number };

// ---------------------------------------------------------------------------
// WebSocket frames
// ---------------------------------------------------------------------------

export type ClientFrame =
	| { t: "subscribe"; sessionId: string }
	| { t: "unsubscribe"; sessionId: string }
	| { t: "cmd"; reqId: string; sessionId: string; cmd: ClientCommand }
	| { t: "ping" };

/** Per-session events delivered to subscribers (WS clients and the Feishu bridge). */
export type SessionEvent =
	/** A sanitized omp frame (see OmpFrame). */
	| { kind: "omp"; frame: OmpFrame }
	/** A message was committed to the display transcript (from omp `message_end`). */
	| { kind: "message"; message: DisplayMessage }
	/** Fresh `get_state` (debounced; after turn_end/agent_end/model/goal/todo changes). */
	| { kind: "state"; state: SlimState }
	| { kind: "subagents"; subagents: SubagentInfo[] }
	| { kind: "canvas"; canvas: CanvasInfo }
	| { kind: "ui_pending"; pendingUi: UiRequest[] }
	| { kind: "summary"; summary: SessionSummary }
	/** omp process exited / restarted; clients should resubscribe for a fresh snapshot. */
	| { kind: "reset" }
	/** Transcript reloaded within the same session. Does not end a turn or cancel pending UI. */
	| { kind: "history" }
	/** Human-readable workspace notice (e.g. `/link` instructions, spawn errors). */
	| { kind: "notice"; level: "info" | "warning" | "error"; message: string };

export type ServerFrame =
	| { t: "hello"; version: string; user: { authenticated: boolean; passwordRequired: boolean } }
	| { t: "sessions"; sessions: SessionSummary[] }
	| { t: "snapshot"; sessionId: string; snapshot: SessionSnapshot }
	| { t: "event"; sessionId: string; event: SessionEvent }
	| { t: "cmd_result"; reqId: string; ok: true; data?: unknown }
	| { t: "cmd_result"; reqId: string; ok: false; error: string; code?: string }
	| { t: "pong" };

// ---------------------------------------------------------------------------
// REST payloads
// ---------------------------------------------------------------------------

export interface CreateSessionRequest {
	cwd: string;
	/** omp `modelPresets` key from ~/.omp/agent/config.yml (`--preset`). */
	preset?: string;
	/** `provider/modelId` (`--model`), overrides the preset's default role. */
	model?: string;
	thinkingLevel?: string;
	/** Adopt an existing omp session (lowercase UUID) instead of starting fresh. */
	resumeSessionId?: string;
	name?: string;
}

export interface PresetsResponse {
	presets: { name: string; defaultModel?: string; thinkingLevel?: string }[];
	/** `modelRoles.default` from config.yml. */
	defaultModel?: string;
	recentCwds: string[];
	home: string;
}

/** A session in omp's own store (~/.omp/agent/sessions), offered for resume. */
export interface OmpSessionInfo {
	id: string;
	cwd: string;
	title: string;
	mtimeMs: number;
	/** True when another process owns the session; null when ownership could not be checked. */
	held: boolean | null;
}

export interface DirEntry {
	name: string;
	kind: "file" | "dir" | "symlink" | "other";
	size: number;
	mtimeMs: number;
}
export interface DirListing {
	path: string;
	entries: DirEntry[];
}
export interface FileContent {
	path: string;
	size: number;
	mtimeMs: number;
	/** "text" content is in `text`; "image"/"binary" are fetched from /api/fs/raw. */
	kind: "text" | "image" | "binary";
	text?: string;
	truncated?: boolean;
	/** highlight.js language guess from the extension. */
	language?: string;
}
export interface GitStatus {
	root: string;
	branch?: string;
	head?: string;
	files: { path: string; index: string; worktree: string }[];
}
export interface GitDiff {
	root: string;
	/** Unified diff text (`git diff` output). */
	diff: string;
	/** What was compared, e.g. "HEAD..worktree", "abc123^..abc123". */
	label: string;
	truncated?: boolean;
}

export const WS_PATH = "/ws";
export const MAX_WS_COMMAND_BYTES = 64 * 1024 * 1024;
export const PROTOCOL_VERSION = "1";
