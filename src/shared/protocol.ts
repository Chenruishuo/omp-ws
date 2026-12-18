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
	/** Browser wire only: long string arguments were cut; `tool_detail` returns them. */
	argsElided?: boolean;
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
	/** Browser wire only: output was cut (images and details are never sent); `tool_detail` returns it. */
	elided?: boolean;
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

export type BtwStatus = "running" | "complete" | "cancelled" | "error" | "interrupted";

export interface BtwHistoryTurn {
	question: string;
	answer: string;
	status: BtwStatus;
	createdAt: number;
	updatedAt: number;
	error?: string;
}

export interface BtwHistoryRecord extends BtwHistoryTurn {
	id: string;
	leafId: string | null;
	followUps?: BtwHistoryTurn[];
}

// ---------------------------------------------------------------------------
// Workspace model
// ---------------------------------------------------------------------------

export type SessionStatus =
	| "dormant" // registered, no omp process yet (spawned lazily on first subscribe/command)
	| "suspended" // explicitly closed by user; omp process stopped, stays parked in sidebar until woken
	| "starting" // omp process spawned, not ready
	| "idle" // ready, nothing running, settled
	| "running" // agent streaming / tools running / compacting, or background work pending
	| "waiting" // a UiRequest is pending an answer
	| "exited" // omp process ended unexpectedly; next command respawns it
	| "error"; // failed to start (see `error`)

export interface SessionSummary {
	/** Stable workspace URL key. */
	id: string;
	/** Current omp session id (changes after /new, /fork, switch inside omp). */
	ompSessionId: string;
	/** Identifies this view of the native conversation; stable across ordinary appends. */
	historyToken: string;
	/** Explicitly false until the live omp process has loaded authoritative history for this token. */
	historySynced?: boolean;
	/** Reload in place, or resume separately only for legacy records with a lost native ID. */
	historyRecovery?: "reload" | "resume";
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
	/** ms epoch when the current active turn/compaction started (present while running/waiting). */
	runStartedAt?: number;
	/** ms epoch of the latest model/tool progress signal during the active run. */
	lastProgressAt?: number;
	contextPercent?: number;
	pendingUi: number;
	queued: number;
	/** Feishu chat linked to this session, if any (display only). */
	feishuLinked?: boolean;
	/** Ephemeral scratch session: runs with `--no-session`, not persisted, deleted when closed. */
	ephemeral?: boolean;
	/** Tucked into the sidebar's folded group; the process and transcript are untouched. */
	folded?: boolean;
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
	btw?: BtwHistoryRecord[];
	/** Side-question records hidden in this workspace; omp keeps them. */
	btwHidden?: string[];
}

// ---------------------------------------------------------------------------
// Commands (browser -> server via WS `cmd`, Feishu bridge -> SessionHandle.command)
// ---------------------------------------------------------------------------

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
	| { type: "prompt"; text: string; expectedSessionId?: string; expectedHistoryToken?: string; images?: ImageContent[]; mode?: "steer" | "followUp" }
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
	/** Read-only: resolves the displayed row to one durable active entry and returns MessageEditSource. */
	| { type: "edit_message"; sourceSessionId: string; sourceHistoryToken: string; index: number; editKey: string }
	/** Navigate the same file's tree before the open entry, then submit once with its original images. */
	| { type: "resend_message"; sourceSessionId: string; sourceHistoryToken: string; entryId: string; text: string }
	/** Read the active transcript without navigating. Returns { sessionId, historyToken } for the installed snapshot. */
	| { type: "reload_history" }
	/** Gracefully stop the session's omp process (if running) and respawn it in place. */
	| { type: "restart"; expectedSessionId?: string; expectedHistoryToken?: string }
	/** Move the native conversation to another project, not the project's files. */
	| { type: "move"; cwd: string; expectedCwd: string; expectedSessionId: string; expectedHistoryToken: string }
	/** Stop the session's omp process to free memory/GPU while keeping the session parked in the sidebar. */
	| { type: "suspend"; expectedSessionId?: string; expectedHistoryToken?: string }
	/** Wake a suspended/dormant/exited session by spawning its omp process. */
	| { type: "wake" }
	| { type: "rename"; name: string }
	/** Fold (or unfold) the session in the sidebar. Workspace display state only: never starts omp. */
	| { type: "fold"; folded: boolean }
	/** Result: `{ messages: DisplayMessage[], hasMore: boolean }` — messages with index < `before`, newest last. */
	| { type: "older_messages"; before: number; limit?: number }
	/** Result: `{ args?, result? }` — a transcript tool call's full arguments and result (images dropped). */
	| { type: "tool_detail"; toolCallId: string }
	| { type: "steer_subagent"; subagentId: string; message: string }
	| { type: "cancel_subagent"; subagentId: string }
	| { type: "subagent_messages"; subagentId: string; fromByte?: number }
	/** Ask an ephemeral side question (`/btw`) over the current context without interrupting the main turn. */
	| { type: "btw"; question: string; recordId?: string; expectedSessionId?: string; expectedHistoryToken?: string }
	| { type: "btw_cancel"; recordId?: string }
	/** Hide (or show again) a side-question record in this workspace only; omp's record is untouched. Result: `{ hidden: string[] }`. */
	| { type: "btw_hide"; recordId: string; hidden: boolean };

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
	| { kind: "btw_record"; record: BtwHistoryRecord }
	| { kind: "btw_delta"; recordId: string; delta: string }
	| { kind: "btw_history"; records: BtwHistoryRecord[] }
	| { kind: "btw_hidden"; ids: string[] }
	| { kind: "canvas"; canvas: CanvasInfo }
	| { kind: "ui_pending"; pendingUi: UiRequest[] }
	| { kind: "summary"; summary: SessionSummary }
	/** Process or native conversation context changed; obtain a fresh snapshot. */
	| { kind: "reset" }
	/** Transcript reloaded within the same session. Does not end a turn or cancel pending UI. */
	| { kind: "history" }
	/** Human-readable workspace notice (e.g. `/link` instructions, spawn errors). */
	| { kind: "notice"; level: "info" | "warning" | "error"; message: string };

export type ServerFrame =
	| { t: "hello"; version: string; user: { authenticated: boolean; passwordRequired: boolean }; serverNow?: number }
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
	/** Working directory. Required for normal sessions; omitted for `ephemeral` to use an isolated temp dir. */
	cwd?: string;
	/** Ephemeral scratch session (`--no-session`, isolated temp dir, deleted when closed). */
	ephemeral?: boolean;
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
export interface DirSuggestResponse {
	/** Directory whose children are listed (expanded absolute path). */
	base: string;
	/** Expanded absolute form of the requested input path. */
	resolved: string;
	/** True when `resolved` itself is an existing directory. */
	isDir: boolean;
	/** Parent directory of `base`, when `base` is not `/`. */
	parent?: string;
	dirs: { name: string; path: string }[];
}
export interface FileSearchEntry {
	/** Path relative to `cwd` (directories end with `/`). */
	path: string;
	kind: "file" | "dir";
}
export interface FileSearchResponse {
	cwd: string;
	query: string;
	entries: FileSearchEntry[];
	truncated: boolean;
}
export interface UploadedFileInfo {
	name: string;
	path: string;
	size: number;
	mimeType?: string;
}
export interface FileContent {
	path: string;
	size: number;
	mtimeMs: number;
	/** "text" content is in `text`; "image"/"binary"/"pdf" are fetched from /api/fs/raw, "document" (office formats) as PDF from /api/fs/preview. */
	kind: "text" | "image" | "binary" | "pdf" | "document";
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
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const PROTOCOL_VERSION = "1";
