// App store + WebSocket client. One singleton `app`; components re-render via
// `app.listen` (rAF-coalesced notifications).
import type {
	AssistantMessage,
	BtwHistoryRecord,
	ClientCommand,
	ClientFrame,
	DisplayMessage,
	ImageContent,
	ServerFrame,
	SessionEvent,
	SessionSnapshot,
	SessionStatus,
	SessionSummary,
	UiRequest,
	UploadedFileInfo,
} from "../../src/shared/protocol.ts";
import { MAX_WS_COMMAND_BYTES, WS_PATH } from "../../src/shared/protocol.ts";
import { applyAssistantDelta, isRecord } from "../../src/shared/messages.ts";
import type { AssistantDeltaEvent } from "../../src/shared/protocol.ts";
import { api } from "./api.ts";
import { EditOutcomeUnknown, MessageEdit } from "./message-edit.ts";
import { clearPromptHistory } from "./prompt-history.ts";
import { clearRenderedMarkdown } from "./markdown.ts";
import { clearListingCaches } from "./listing-cache.ts";
import { DisplayedHistory, historyIdentity, type ScrollAnchor } from "./displayed-history.ts";
import { rowMessageIndex } from "./transcript.ts";

export type ConnState = "boot" | "login" | "connecting" | "open" | "closed";

export type BoardTab = "canvas" | "files" | "git" | "viewer";

export type QuickChoice = { kind: "preset"; expectedSessionId: string; expectedHistoryToken: string } | { kind: "effort" };
type Modal =
	| QuickChoice
	| { kind: "model"; query: string }
	| { kind: "skills"; query: string }
	| { kind: "agents"; selected?: string }
	| { kind: "btw"; selected?: string }
	| { kind: "new-session"; resumeOnly?: boolean }
	| { kind: "move-session"; summary: SessionSummary };

export interface ReloadedHistory {
	sessionId: string;
	historyToken: string;
}

interface ComposerDraft {
	text: string;
	images: ImageContent[];
	files: UploadedFileInfo[];
	focusRequested: boolean;
	/** An unsent edit may only be submitted as a prompt on the path the user reviewed. */
	recoveredEdit?: ReloadedHistory;
	/** A missing admission ACK is not a rejection. Keep a copy outside the sendable draft. */
	uncertainEdit?: { text: string; images: ImageContent[] };
	/** Attachments still being read or uploaded; they land in this draft, so sending waits for them. */
	pendingImages: number;
	pendingUploads: number;
}

export type ViewerTarget =
	| { type: "file"; path: string; fallbackPath?: string; line?: number; endLine?: number }
	| { type: "diff"; rev: string; path?: string };

export interface BoardState {
	cwd?: string;
	tab: BoardTab;
	filesPath: string | null;
	showHidden: boolean;
	viewer: ViewerTarget | null;
	canvasBadge: boolean;
	sawCanvas: boolean;
}

export interface Toast {
	id: number;
	level: "info" | "warning" | "error";
	message: string;
}

const SEEN_KEY = "ompws.seen";
const SIDEBAR_KEY = "ompws.sidebar";
const BOARD_KEY = "ompws.boardCollapsed";
export const NARROW_QUERY = "(max-width: 799px)";
const FOLDED_KEY = "ompws.foldedOpen";
const SPLIT_KEY = "ompws.split";
/** Sessions whose last transcript is kept as a preview for an instant return. */
const RECENT_SNAPSHOTS = 8;
/** Rows kept per preview: the snapshot tail size, not pages loaded with "load older". */
const PREVIEW_ROWS = 200;
/** Requests (each up to the server's 500-row page) spent paging back to a remembered scroll anchor. */
const ANCHOR_FETCH_REQUESTS = 10;
/** Rows fetched beyond the anchor, so the rows above it are there too. */
const ANCHOR_CONTEXT_ROWS = 50;

function loadSeen(): Record<string, number> {
	try {
		const raw = localStorage.getItem(SEEN_KEY);
		const parsed: unknown = raw ? JSON.parse(raw) : null;
		if (isRecord(parsed)) {
			const out: Record<string, number> = {};
			for (const [k, v] of Object.entries(parsed)) if (typeof v === "number") out[k] = v;
			return out;
		}
	} catch {
		/* fresh */
	}
	return {};
}

interface PendingCmd {
	resolve: (data: unknown) => void;
	reject: (err: Error) => void;
	timer?: number;
	type: ClientCommand["type"];
}
export class CmdError extends Error {
	constructor(
		message: string,
		readonly code?: string,
	) {
		super(message);
		this.name = "CmdError";
	}
}


export class App {
	conn: ConnState = "boot";
	version = "";
	passwordRequired = false;
	authenticated = false;
	loginError = "";

	sessions: SessionSummary[] = [];
	currentId: string | null = null;
	snapshot: SessionSnapshot | null = null;
	private transcript: DisplayedHistory | null = null;
	/** Last authoritative history notice on the current tab/connection, not the snapshot it requested. */
	private historyNotice: Extract<SessionEvent, { kind: "history" }> | null = null;

	boards: Record<string, BoardState> = {};
	toasts: Toast[] = [];
	/** Unsent input belongs to the workspace tab, including while its composer is unmounted. */
	private drafts = new Map<string, ComposerDraft>();
	readonly messageEdits = new Map<string, MessageEdit>();
	private returnAfterEphemeral = new Map<string, string>();
	/** Last snapshots of recently left sessions (bounded tails), for `preview`. */
	private readonly recentSnapshots = new Map<string, SessionSnapshot>();
	/**
	 * Read-only transcript of the current session from its last visit, shown until the subscription's
	 * snapshot lands. Never a `snapshot`: it carries no history authority, dialogs, or run controls.
	 */
	preview: SessionSnapshot | null = null;
	/**
	 * Where each session's transcript was left when not at its bottom: the first visible row and its
	 * offset from the viewport top. No entry means "at the bottom", which is also where a new session opens.
	 */
	readonly scrollAnchors = new Map<string, ScrollAnchor>();
	/** The history identity a snapshot's (or preview's) rows were loaded under. Later frames relabel its summary. */
	private readonly rowIdentity = new WeakMap<SessionSnapshot, string>();
	/** Previews whose rows stop before the conversation's end (a window around an older scroll anchor). */
	private readonly cutPreviews = new WeakSet<SessionSnapshot>();
	/** The landed snapshot being paged back to its scroll anchor; the preview stays up until it is there. */
	anchorFetch: SessionSnapshot | null = null;
	/** A (re)subscription is out: its snapshot will replace the current one. */
	awaitingSnapshot = false;

	sidebarCollapsed = localStorage.getItem(SIDEBAR_KEY) === "1";
	boardCollapsed = localStorage.getItem(BOARD_KEY) === "1";
	/** The sidebar's folded group is expanded. Closed by default: folding exists to keep those rows out of reach. */
	foldedOpen = localStorage.getItem(FOLDED_KEY) === "1";
	mobilePane: "chat" | "board" = "chat";
	splitPx = Number(localStorage.getItem(SPLIT_KEY)) || 0;

	modal: Modal | null = null;
	phoneSidebar = false;

	private ws: WebSocket | null = null;
	private attempts = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private pingTimer: ReturnType<typeof setInterval> | null = null;
	private pending: Record<string, PendingCmd> = {};
	/** Estimated server_epoch - client_epoch (ms) from WS `hello.serverNow`. */
	private serverClockOffset = 0;

	serverNow(): number {
		return Date.now() + this.serverClockOffset;
	}
	private listeners = new Set<() => void>();
	private notifyScheduled = false;
	private seen: Record<string, number> = loadSeen();
	private prevStatus: Record<string, SessionStatus> = {};
	private toastSeq = 0;

	// -- store plumbing -------------------------------------------------------

	listen(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	touch(): void {
		if (this.notifyScheduled) return;
		this.notifyScheduled = true;
		const flush = () => {
			this.notifyScheduled = false;
			for (const fn of [...this.listeners]) fn();
		};
		if (typeof requestAnimationFrame === "function") requestAnimationFrame(flush);
		else queueMicrotask(flush);
	}

	// -- lifecycle ------------------------------------------------------------

	async start(): Promise<void> {
		window.addEventListener("hashchange", () => {
			const id = location.hash.replace(/^#\/?/, "");
			if (id && id !== this.currentId) this.selectSession(id);
		});
		document.addEventListener("visibilitychange", () => {
			if (!document.hidden && this.currentId) this.markSeen(this.currentId);
			this.updateTitle();
		});
		try {
			const me = await api.me();
			this.passwordRequired = me.passwordRequired;
			this.authenticated = me.authenticated;
			if (me.passwordRequired && !me.authenticated) {
				this.conn = "login";
				this.touch();
				return;
			}
		} catch {
			/* server may not implement /api/me in mocks; try the WS anyway */
		}
		this.connect();
	}

	async login(password: string): Promise<void> {
		this.loginError = "";
		this.touch();
		try {
			await api.login(password);
			this.authenticated = true;
			this.connect();
		} catch (err) {
			this.loginError = err instanceof Error && err.message.includes("401") ? "Wrong password" : String(err instanceof Error ? err.message : err);
			this.touch();
		}
	}

	connect(): void {
		if (this.ws && this.ws.readyState < WebSocket.CLOSING) return;
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		this.conn = "connecting";
		this.touch();
		const proto = location.protocol === "https:" ? "wss:" : "ws:";
		const ws = new WebSocket(`${proto}//${location.host}${WS_PATH}`);
		this.ws = ws;
		ws.onopen = () => {
			this.attempts = 0;
			this.conn = "open";
			if (this.currentId) this.subscribeTranscript(this.currentId);
			clearInterval(this.pingTimer ?? undefined);
			this.pingTimer = setInterval(() => this.send({ t: "ping" }), 30_000);
			this.touch();
		};
		ws.onmessage = event => {
			if (this.ws !== ws || typeof event.data !== "string") return;
			let frame: unknown;
			try {
				frame = JSON.parse(event.data);
			} catch {
				return;
			}
			if (isRecord(frame) && typeof frame.t === "string") this.handleFrame(frame as ServerFrame);
		};
		ws.onclose = () => {
			if (this.ws !== ws) return;
			this.ws = null;
			this.transcript = null;
			this.historyNotice = null;
			if (this.pingTimer) {
				clearInterval(this.pingTimer);
				this.pingTimer = null;
			}
			for (const [reqId, p] of Object.entries(this.pending)) {
				clearTimeout(p.timer);
				p.reject(
					p.type === "resend_message"
						? new EditOutcomeUnknown("connection lost after dispatch")
						: p.type === "restart"
							? new CmdError("Connection lost while restarting; check session status after reconnect.", "connection_lost")
							: new CmdError("connection lost", "connection_lost"),
				);
				delete this.pending[reqId];
			}
			this.conn = "closed";
			this.touch();
			const delay = Math.min(500 * 2 ** this.attempts, 8_000) * (0.7 + Math.random() * 0.6);
			this.attempts++;
			this.reconnectTimer = setTimeout(async () => {
				try {
					const me = await api.me();
					if (this.ws) return;
					if (me.passwordRequired && !me.authenticated) {
						this.authenticated = false;
						this.passwordRequired = true;
						this.conn = "login";
						this.snapshot = this.preview = this.anchorFetch = null;
						this.recentSnapshots.clear();
						this.scrollAnchors.clear();
						clearRenderedMarkdown();
						clearListingCaches();
						this.modal = null;
						this.drafts.clear();
						this.messageEdits.clear();
						clearPromptHistory();
						this.sessions = [];
						this.touch();
						return;
					}
				} catch { /* server still offline */ }
				this.connect();
			}, delay);
		};
		ws.onerror = () => ws.close();
	}

	private send(frame: ClientFrame): void {
		if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
	}

	// -- commands -------------------------------------------------------------

	async cmd(cmd: ClientCommand, sessionId = this.currentId): Promise<unknown> {
		if (!sessionId) throw new Error("no session selected");
		if (this.ws?.readyState !== WebSocket.OPEN) throw new Error("not connected");
		if (cmd.type === "prompt" && !this.isDisplayedSession(sessionId, cmd.expectedSessionId, cmd.expectedHistoryToken)) {
			throw new Error("The displayed conversation changed or is refreshing. Nothing was sent; review the transcript before sending.");
		}
		const reqId = Math.random().toString(36).slice(2) + Date.now().toString(36);
		const frame = JSON.stringify({ t: "cmd", reqId, sessionId, cmd } satisfies ClientFrame);
		// UTF-8 costs at most three bytes per UTF-16 code unit. Ordinary commands need no second encoding.
		if (frame.length > MAX_WS_COMMAND_BYTES || (frame.length * 3 > MAX_WS_COMMAND_BYTES && new Blob([frame]).size > MAX_WS_COMMAND_BYTES)) {
			throw new Error("Command exceeds the 64 MiB WebSocket limit; reduce attachment size.");
		}
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		this.ws.send(frame);
		// Native session_before_tree and session_start hooks can legitimately wait for a human indefinitely.
		const timer = cmd.type === "resend_message" || cmd.type === "restart" || cmd.type === "move" || cmd.type === "suspend" || cmd.type === "wake" ? undefined : window.setTimeout(() => {
			delete this.pending[reqId];
			reject(new CmdError(`command ${cmd.type} timed out`, "timeout"));
		}, 600_000);
		this.pending[reqId] = { resolve, reject, timer, type: cmd.type };
		return promise;
	}

	/** cmd() + toast on failure, for fire-and-forget UI actions. */
	run(cmd: ClientCommand, sessionId = this.currentId): void {
		this.cmd(cmd, sessionId).catch(err => this.toast("error", err instanceof Error ? err.message : String(err)));
	}

	historyOf(snapshot: SessionSnapshot | null): DisplayedHistory | null {
		const history = this.transcript;
		return history && history.workspaceId === this.currentId && history.owns(snapshot) ? history : null;
	}

	isDisplayedSession(workspaceId: string, nativeId: string | undefined, token: string | undefined): boolean {
		const history = this.historyOf(this.snapshot);
		return !!history && workspaceId === history.workspaceId && nativeId === history.sessionId && token === history.token;
	}

	async reloadHistory(sessionId: string): Promise<ReloadedHistory> {
		const previous = this.historyNotice;
		const result = await this.cmd({ type: "reload_history" }, sessionId);
		// A subscribed client already requested a fresh snapshot on the history notice, which
		// precedes the command result. If this tab had no active subscription, request one explicitly.
		if (this.currentId === sessionId && (!this.historyNotice || this.historyNotice === previous)) this.subscribeTranscript(sessionId);
		if (!isRecord(result) || typeof result.sessionId !== "string" || !result.sessionId || typeof result.historyToken !== "string" || !result.historyToken) {
			throw new Error("The server did not confirm which history was reloaded.");
		}
		return { sessionId: result.sessionId, historyToken: result.historyToken };
	}

	async restartSession(sessionId: string, guard?: { expectedSessionId?: string; expectedHistoryToken?: string }): Promise<void> {
		await this.cmd({ type: "restart", ...(guard?.expectedSessionId ? { expectedSessionId: guard.expectedSessionId } : {}), ...(guard?.expectedHistoryToken ? { expectedHistoryToken: guard.expectedHistoryToken } : {}) }, sessionId);
	}

	async suspendSession(sessionId: string, guard?: { expectedSessionId?: string; expectedHistoryToken?: string }): Promise<void> {
		await this.cmd({ type: "suspend", ...(guard?.expectedSessionId ? { expectedSessionId: guard.expectedSessionId } : {}), ...(guard?.expectedHistoryToken ? { expectedHistoryToken: guard.expectedHistoryToken } : {}) }, sessionId);
	}

	async wakeSession(sessionId: string): Promise<void> {
		await this.cmd({ type: "wake" }, sessionId);
	}

	private subscribeTranscript(sessionId: string): void {
		this.transcript = null;
		this.awaitingSnapshot = true;
		this.send({ t: "subscribe", sessionId });
		this.touch();
	}

	// -- frames ---------------------------------------------------------------

	private handleFrame(frame: ServerFrame): void {
		switch (frame.t) {
			case "hello":
				this.version = frame.version;
				this.authenticated = frame.user.authenticated;
				this.passwordRequired = frame.user.passwordRequired;
				if (typeof frame.serverNow === "number") this.serverClockOffset = frame.serverNow - Date.now();
				if (frame.user.passwordRequired && !frame.user.authenticated) {
					this.conn = "login";
					this.ws?.close();
				}
				break;
			case "sessions": {
				this.sessions = frame.sessions;
				const live = new Set(frame.sessions.map(s => s.id));
				for (const id of this.drafts.keys()) if (!live.has(id)) this.drafts.delete(id);
				for (const id of this.messageEdits.keys()) if (!live.has(id)) this.messageEdits.delete(id);
				for (const id of this.recentSnapshots.keys()) if (!live.has(id)) this.recentSnapshots.delete(id);
				for (const id of this.scrollAnchors.keys()) if (!live.has(id)) this.scrollAnchors.delete(id);
				let preferredReturn: string | undefined;
				const current = frame.sessions.find(s => s.id === this.currentId);
				if (current && this.snapshot) this.snapshot.summary = this.mergeSummary(this.snapshot.summary, current);
				if (this.currentId && !current) {
					preferredReturn = this.returnAfterEphemeral.get(this.currentId);
					this.returnAfterEphemeral.delete(this.currentId);
					this.send({ t: "unsubscribe", sessionId: this.currentId });
					this.currentId = this.snapshot = this.transcript = this.preview = this.anchorFetch = null;
					if (this.modal?.kind !== "new-session") this.modal = null;
				}
				for (const id of this.returnAfterEphemeral.keys()) {
					if (!frame.sessions.some(s => s.id === id)) this.returnAfterEphemeral.delete(id);
				}
				for (const s of frame.sessions) this.checkFinished(s);
				if (!this.currentId) {
					const fromHash = location.hash.replace(/^#\/?/, "");
					const target = (preferredReturn ? frame.sessions.find(s => s.id === preferredReturn) : undefined)
						?? frame.sessions.find(s => s.id === fromHash)
						?? frame.sessions.find(s => !s.folded) ?? frame.sessions[0];
					if (target) this.selectSession(target.id);
				}
				this.updateTitle();
				break;
			}
			case "snapshot":
				if (frame.sessionId === this.currentId) {
					const snap = frame.snapshot;
					this.snapshot = snap;
					this.awaitingSnapshot = false;
					this.rowIdentity.set(snap, historyIdentity(snap.summary));
					this.transcript = new DisplayedHistory(snap);
					this.markSeen(frame.sessionId);
					if (!this.revealAtAnchor(snap)) {
						this.anchorFetch = null;
						this.preview = null;
						this.recentSnapshots.delete(frame.sessionId); // superseded; never preview an older state again
					}
				}
				break;
			case "event":
				this.applyEvent(frame.sessionId, frame.event);
				break;
			case "cmd_result": {
				const pending = this.pending[frame.reqId];
				if (pending) {
					clearTimeout(pending.timer);
					delete this.pending[frame.reqId];
					if (frame.ok) pending.resolve(frame.data);
					else if (pending.type === "resend_message" && frame.code === "rewind_unknown") pending.reject(new EditOutcomeUnknown("the server could not confirm the outcome"));
					else pending.reject(new CmdError(frame.error, frame.code));
				}
				break;
			}
			case "pong":
				return;
		}
		this.touch();
	}

	private applyEvent(sessionId: string, event: SessionEvent): void {
		if (event.kind === "summary") {
			this.sessions = this.sessions.some(s => s.id === sessionId)
				? this.sessions.map(s => (s.id === sessionId ? event.summary : s))
				: [...this.sessions, event.summary];
			this.checkFinished(event.summary);
			this.updateTitle();
		}
		if (sessionId !== this.currentId) return;
		const snap = this.snapshot;
		switch (event.kind) {
			case "omp":
				if (snap) this.applyOmpFrame(snap, event.frame);
				break;
			case "message":
				if (snap && this.historyOf(snap)) this.appendMessage(snap, event.message);
				if (!document.hidden) this.markSeen(sessionId);
				break;
			case "state":
				if (snap) snap.state = event.state;
				break;
			case "subagents":
				if (snap) snap.subagents = event.subagents;
				break;
			case "btw_record":
				if (snap) this.upsertBtw(snap, event.record);
				break;
			case "btw_delta":
				if (snap) this.applyBtwDelta(snap, event.recordId, event.delta);
				break;
			case "btw_history":
				if (snap) snap.btw = event.records;
				break;
			case "btw_hidden":
				if (snap) snap.btwHidden = event.ids;
				break;
			case "canvas": {
				if (snap) snap.canvas = event.canvas;
				const board = this.board(sessionId);
				// Switching tabs unmounts the preview. Don't do it behind a collapsed board.
				const hidden = this.desktopBoardHidden();
				if (!board.sawCanvas && !hidden) board.tab = "canvas";
				board.sawCanvas = true;
				board.canvasBadge = hidden || board.tab !== "canvas";
				break;
			}
			case "ui_pending":
				if (snap) {
					snap.pendingUi = event.pendingUi;
					snap.summary.pendingUi = event.pendingUi.length;
				}
				break;
			case "summary":
				if (snap) {
					snap.summary = this.mergeSummary(snap.summary, event.summary);
					if (event.summary.status === "suspended") {
						snap.streaming = null;
						snap.runningTools = [];
						snap.pendingUi = [];
						snap.subagents = [];
					}
				}
				break;
			case "history":
				this.historyNotice = event;
				this.subscribeTranscript(sessionId);
				break;
			case "reset":
				this.subscribeTranscript(sessionId);
				break;
			case "notice":
				if (event.level === "error") this.historyNotice = null; // a failed subscribe is reported as a notice
				this.toast(event.level, event.message);
				break;
		}
	}

	private applyOmpFrame(snap: SessionSnapshot, frame: { type: string; [k: string]: unknown }): void {
		if ((frame.type.startsWith("message_") || frame.type.startsWith("tool_execution_")) && !this.historyOf(snap)) return;
		switch (frame.type) {
			case "command_output":
				if (typeof frame.text === "string") this.toast("info", frame.text);
				break;
			case "prompt_result":
				if (frame.status === "error" && isRecord(frame.error) && typeof frame.error.message === "string") this.toast("error", frame.error.message);
				break;
			case "available_commands_update":
				if (Array.isArray(frame.commands)) snap.commands = frame.commands.filter(c => isRecord(c) && typeof c.name === "string");
				break;
			case "notice":
				if (typeof frame.message === "string") this.toast(frame.level === "error" ? "error" : frame.level === "warning" ? "warning" : "info", frame.message);
				break;
			case "message_update": {
				this.bumpProgress(snap);
				const ev = frame.assistantMessageEvent;
				if (!isRecord(ev) || typeof ev.type !== "string") return;
				const messageId = typeof frame.messageId === "string" ? frame.messageId : "";
				const base: AssistantMessage =
					snap.streaming && snap.streaming.messageId === messageId ? snap.streaming.message : { role: "assistant", content: [] };
				const next = applyAssistantDelta(base, ev as AssistantDeltaEvent);
				snap.streaming = { messageId, message: next };
				break;
			}
			case "message_start": {
				this.bumpProgress(snap);
				const msg = frame.message;
				if (isRecord(msg) && msg.role === "assistant" && Array.isArray(msg.content)) {
					const messageId = typeof frame.messageId === "string" ? frame.messageId : "";
					if (!snap.streaming || snap.streaming.messageId !== messageId) {
						snap.streaming = { messageId, message: { ...msg, role: "assistant", content: msg.content } };
					}
				}
				break;
			}
			case "tool_execution_start": {
				this.bumpProgress(snap);
				const toolCallId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
				if (!toolCallId) return;
				if (!snap.runningTools.some(t => t.toolCallId === toolCallId)) {
					snap.runningTools = [
						...snap.runningTools,
						{
							toolCallId,
							toolName: typeof frame.toolName === "string" ? frame.toolName : "",
							args: frame.args,
							startedAt: Date.now(),
						},
					];
				}
				break;
			}
			case "tool_execution_update": {
				this.bumpProgress(snap);
				const toolCallId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
				snap.runningTools = snap.runningTools.map(t => (t.toolCallId === toolCallId ? { ...t, partial: frame.partialResult } : t));
				break;
			}
			case "tool_execution_end": {
				this.bumpProgress(snap);
				const toolCallId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
				snap.runningTools = snap.runningTools.filter(t => t.toolCallId !== toolCallId);
				break;
			}
			case "agent_start":
			case "turn_start":
			case "tool_stream_update":
			case "subagent_progress":
				this.bumpProgress(snap);
				break;
			case "agent_end":
			case "turn_end":
				this.bumpProgress(snap);
				snap.runningTools = [];
				break;
		}
	}

	private mergeSummary(prev: SessionSummary, next: SessionSummary): SessionSummary {
		if (next.status !== "running" && next.status !== "waiting") return next;
		const sameRun = prev.runStartedAt !== undefined && next.runStartedAt !== undefined && prev.runStartedAt === next.runStartedAt;
		const runStartedAt = next.runStartedAt ?? prev.runStartedAt;
		const lastProgressAt = sameRun && prev.lastProgressAt !== undefined && next.lastProgressAt !== undefined
			? Math.max(prev.lastProgressAt, next.lastProgressAt)
			: next.lastProgressAt ?? (sameRun ? prev.lastProgressAt : undefined);
		return {
			...next,
			...(runStartedAt !== undefined ? { runStartedAt } : {}),
			...(lastProgressAt !== undefined ? { lastProgressAt } : {}),
		};
	}

	private bumpProgress(snap: SessionSnapshot): void {
		const now = this.serverNow();
		snap.summary = {
			...snap.summary,
			runStartedAt: snap.summary.runStartedAt ?? now,
			lastProgressAt: now,
		};
	}

	private upsertBtw(snap: SessionSnapshot, record: BtwHistoryRecord): void {
		const list = snap.btw ? [...snap.btw] : [];
		const idx = list.findIndex(r => r.id === record.id);
		if (idx >= 0) list.splice(idx, 1);
		list.unshift(record);
		snap.btw = list;
	}

	private applyBtwDelta(snap: SessionSnapshot, recordId: string, delta: string): void {
		const list = snap.btw;
		if (!list) return;
		snap.btw = list.map(rec => {
			if (rec.id !== recordId) return rec;
			if (rec.followUps && rec.followUps.length > 0) {
				const followUps = rec.followUps.map((f, i) =>
					i === rec.followUps!.length - 1 ? { ...f, answer: f.answer + delta, updatedAt: Date.now() } : f,
				);
				return { ...rec, followUps };
			}
			return { ...rec, answer: rec.answer + delta, updatedAt: Date.now() };
		});
	}

	private appendMessage(snap: SessionSnapshot, message: DisplayMessage): void {
		const rows = snap.messages;
		const last = rows.at(-1);
		if (!last || last.index < message.index) {
			snap.messages = [...rows, message];
		} else {
			const i = rows.findIndex(row => row.index >= message.index);
			if (rows[i]!.index === message.index) return;
			snap.messages = rows.toSpliced(i, 0, message);
		}
		if (
			message.message.role === "assistant" &&
			snap.streaming &&
			(!message.messageId || message.messageId === snap.streaming.messageId)
		) {
			snap.streaming = null;
		}
	}

	// -- sessions -------------------------------------------------------------

	selectSession(id: string): void {
		if (this.currentId === id) return;
		if (this.currentId) {
			this.send({ t: "unsubscribe", sessionId: this.currentId });
			const left = this.snapshot;
			const rows = left ? this.rowIdentity.get(left) : undefined;
			// Any snapshot can be drawn read-only, including a sleeping session's (no history authority needed).
			if (left && rows !== undefined && left.summary.id === this.currentId) {
				// The rows around where the user left off: the tail, or a window around a remembered scroll anchor.
				const anchor = this.scrollAnchors.get(this.currentId);
				const want = anchor?.history === rows ? rowMessageIndex(anchor.key) : undefined;
				const all = left.messages;
				const shown = this.preview;
				if (want !== undefined && !(all[0] && all[0].index <= want) && shown && this.rowIdentity.get(shown) === rows && shown.messages[0] && shown.messages[0].index <= want) {
					// Left while still paging back to the anchor: the preview on screen holds it, the snapshot does not.
					this.recentSnapshots.delete(this.currentId);
					this.recentSnapshots.set(this.currentId, shown);
				} else {
					let start = Math.max(0, all.length - PREVIEW_ROWS);
					if (want !== undefined) {
						const at = all.findIndex(m => m.index >= want);
						if (at >= 0 && at < start) start = Math.max(0, at - PREVIEW_ROWS / 4);
					}
					// Never cut between a tool call and its results: the cut-off call would read as still running.
					let end = Math.min(all.length, start + PREVIEW_ROWS);
					while (end < all.length && all[end]!.message.role === "toolResult") end++;
					const messages = all.slice(start, end);
					// Only what a read-only transcript draws; live state is stale once unsubscribed, so no run banner either.
					const summary = left.summary.status === "running" ? { ...left.summary, status: "idle" as const } : left.summary;
					const preview: SessionSnapshot = { ...left, summary, messages, hasMore: left.hasMore || start > 0, streaming: null, runningTools: [], pendingUi: [] };
					this.rowIdentity.set(preview, rows);
					if (end < all.length) this.cutPreviews.add(preview);
					this.recentSnapshots.delete(this.currentId);
					this.recentSnapshots.set(this.currentId, preview);
				}
				if (this.recentSnapshots.size > RECENT_SNAPSHOTS) this.recentSnapshots.delete(this.recentSnapshots.keys().next().value!);
			}
		}
		this.anchorFetch = null;
		this.currentId = id;
		this.snapshot = null;
		// Like a terminal tab: show where the session was at once, read-only, until its fresh snapshot lands.
		this.preview = this.recentSnapshots.get(id) ?? null;
		this.historyNotice = null;
		if (this.modal?.kind !== "new-session") this.modal = null;
		this.mobilePane = "chat";
		this.phoneSidebar = false;
		location.hash = `#/${id}`;
		this.subscribeTranscript(id);
		this.markSeen(id);
		this.touch();
	}

	/** The history identity `snapshot`'s rows (or a preview's) were loaded under. */
	rowsIdentity(snapshot: SessionSnapshot): string | undefined {
		return this.rowIdentity.get(snapshot);
	}

	/** A preview that is a window above the conversation's end: its bottom is not the session's bottom. */
	previewEndsEarly(preview: SessionSnapshot): boolean {
		return this.cutPreviews.has(preview);
	}

	/**
	 * The user left this history scrolled into rows older than the landed tail (paged in on that visit):
	 * page back to them before showing the snapshot, keeping the preview (already at that place) up meanwhile.
	 * Pages by raw message index, so hidden rows never stall it. False when there is nothing to fetch.
	 */
	private revealAtAnchor(snap: SessionSnapshot): boolean {
		const history = this.historyOf(snap);
		const rows = this.rowIdentity.get(snap);
		// The anchor is reread each round: the user can keep scrolling the preview meanwhile.
		const target = (): number | undefined => {
			const anchor = this.scrollAnchors.get(snap.summary.id);
			return anchor && anchor.history === rows ? rowMessageIndex(anchor.key) : undefined;
		};
		const first = snap.messages[0]?.index;
		const want = target();
		if (!history || want === undefined || first === undefined || want >= first || !snap.hasMore) return false;
		this.anchorFetch = snap;
		void (async () => {
			let superseded = false;
			try {
				for (let n = 0; n < ANCHOR_FETCH_REQUESTS && snap.hasMore; n++) {
					if (this.historyOf(snap) !== history) {
						superseded = true;
						break;
					}
					const head = snap.messages[0]!.index;
					const goal = target();
					if (goal === undefined || head <= goal) break;
					if (!(await history.loadOlder(this, head - goal + ANCHOR_CONTEXT_ROWS))) {
						superseded = this.historyOf(snap) !== history;
						break;
					}
				}
			} catch (err) {
				// A request refused because its rows were replaced is superseded like any other; only a real failure is reported.
				if (this.historyOf(snap) !== history) superseded = true;
				else if (this.snapshot === snap) this.toast("error", err instanceof Error ? err.message : String(err));
			} finally {
				// Rows replaced under the fetch (history reload, switch): the preview on screen stays until the
				// next snapshot decides. Otherwise the loaded rows now reach as far back as they can: show them.
				if (this.anchorFetch === snap && !superseded) {
					this.anchorFetch = null;
					this.preview = null;
					this.recentSnapshots.delete(snap.summary.id);
					this.touch();
				}
			}
		})();
		return true;
	}

	async refreshSessions(): Promise<void> {
		try {
			this.sessions = await api.sessions();
			this.updateTitle();
			this.touch();
		} catch {
			/* offline; WS will push */
		}
	}

	async createTempSession(): Promise<SessionSummary> {
		const prevId = this.currentId;
		const prevSummary = prevId ? this.sessions.find(s => s.id === prevId) : undefined;
		const created = await api.createSession({ ephemeral: true });
		if (prevId && !prevSummary?.ephemeral) this.returnAfterEphemeral.set(created.id, prevId);
		if (!this.sessions.some(s => s.id === created.id)) this.sessions = [created, ...this.sessions];
		this.draftFor(created.id).focusRequested = true;
		this.selectSession(created.id);
		return created;
	}

	async deleteSession(id: string): Promise<void> {
		const returnTo = this.returnAfterEphemeral.get(id);
		this.returnAfterEphemeral.delete(id);
		await api.deleteSession(id);
		const wasCurrent = this.currentId === id;
		this.sessions = this.sessions.filter(s => s.id !== id);
		this.drafts.delete(id);
		this.messageEdits.delete(id);
		if (wasCurrent) {
			this.send({ t: "unsubscribe", sessionId: id });
			this.currentId = this.snapshot = this.transcript = this.anchorFetch = null;
			if (this.modal?.kind !== "new-session") this.modal = null;
			const target = (returnTo ? this.sessions.find(s => s.id === returnTo) : undefined) ?? this.sessions.find(s => !s.folded) ?? this.sessions[0];
			if (target) this.selectSession(target.id);
			else location.hash = "";
		}
		this.updateTitle();
		this.touch();
	}

	board(sessionId: string, cwd?: string): BoardState {
		let board = this.boards[sessionId];
		if (!board) {
			board = { tab: "files", filesPath: null, showHidden: false, viewer: null, canvasBadge: false, sawCanvas: false };
			this.boards[sessionId] = board;
		}
		if (cwd !== undefined && board.cwd !== cwd) {
			if (board.cwd !== undefined) {
				board.filesPath = null;
				board.viewer = null;
				if (board.tab === "viewer") board.tab = "files";
			}
			board.cwd = cwd;
		}
		return board;
	}

	private desktopBoardHidden(): boolean {
		return this.boardCollapsed && !window.matchMedia(NARROW_QUERY).matches;
	}

	setBoardCollapsed(collapsed: boolean): void {
		this.boardCollapsed = collapsed;
		try {
			localStorage.setItem(BOARD_KEY, collapsed ? "1" : "0");
		} catch {
			// Storage quota must not prevent a link opening its viewer.
		}
		this.touch();
	}

	setBoardTab(tab: BoardTab): void {
		if (!this.currentId) return;
		const board = this.board(this.currentId);
		board.tab = tab;
		if (tab === "canvas") board.canvasBadge = false;
		this.touch();
	}

	openViewer(target: ViewerTarget): void {
		if (!this.currentId) return;
		// Apply any move before assigning the new target, even when the board isn't mounted.
		const board = this.board(this.currentId, this.snapshot?.summary.cwd ?? this.sessions.find(s => s.id === this.currentId)?.cwd);
		board.viewer = target;
		board.tab = "viewer";
		this.mobilePane = "board";
		if (this.desktopBoardHidden()) this.setBoardCollapsed(false);
		else this.touch();
	}

	/** A late directory lookup must not take over another session, tab or newer link. */
	resolveViewerPath(target: Extract<ViewerTarget, { type: "file" }>, directory: boolean): boolean {
		const board = this.currentId && this.boards[this.currentId];
		if (!board || board.tab !== "viewer" || board.viewer !== target) return false;
		if (directory) {
			board.filesPath = target.path;
			board.viewer = null;
			board.tab = "files";
		} else if (target.fallbackPath) {
			const { fallbackPath, ...file } = target;
			board.viewer = { ...file, path: fallbackPath };
		} else return false;
		this.touch();
		return true;
	}

	openMessageEdit(history: DisplayedHistory, row: DisplayMessage): void {
		const { workspaceId, sessionId, token } = history;
		if (!row.editKey || this.historyOf(history.snapshot) !== history || this.messageEdits.has(workspaceId)) return;
		const edit = new MessageEdit(this, workspaceId, sessionId, token, row.index, row.editKey);
		if (!edit.atSource) return;
		this.messageEdits.set(workspaceId, edit);
		this.touch();
		void edit.load();
	}

	setModal(modal: Modal | null): void {
		this.modal = modal;
		if (modal) this.phoneSidebar = false;
		this.touch();
	}

	draftFor(id: string): ComposerDraft {
		let draft = this.drafts.get(id);
		if (!draft) {
			draft = { text: "", images: [], files: [], focusRequested: false, pendingImages: 0, pendingUploads: 0 };
			this.drafts.set(id, draft);
		}
		return draft;
	}

	insertIntoComposer(text: string): void {
		if (!this.currentId) return;
		const draft = this.draftFor(this.currentId);
		draft.text = `${draft.text ? `${draft.text}\n` : ""}${text}\n`;
		draft.focusRequested = true;
		this.mobilePane = "chat";
		this.touch();
	}

	insertReference(refPath: string): void {
		if (!this.currentId) return;
		const draft = this.draftFor(this.currentId);
		const token = `@${refPath}`;
		const sep = draft.text.length > 0 && !/\s$/.test(draft.text) ? " " : "";
		draft.text = `${draft.text}${sep}${token} `;
		draft.focusRequested = true;
		this.mobilePane = "chat";
		this.touch();
	}

	// -- unread / notifications ------------------------------------------------

	markSeen(id: string): void {
		const summary = this.sessions.find(s => s.id === id);
		const at = Math.max(Date.now(), summary?.lastAssistantAt ?? 0);
		if ((this.seen[id] ?? 0) >= at) return;
		this.seen[id] = at;
		try {
			localStorage.setItem(SEEN_KEY, JSON.stringify(this.seen));
		} catch {
			/* best effort */
		}
		this.updateTitle();
	}

	isUnread(summary: SessionSummary): boolean {
		if (!summary.lastAssistantAt) return false;
		if (summary.id === this.currentId && !document.hidden) return false;
		return summary.lastAssistantAt > (this.seen[summary.id] ?? 0);
	}

	unreadCount(): number {
		return this.sessions.filter(s => this.isUnread(s)).length;
	}

	private updateTitle(): void {
		const unread = this.unreadCount();
		const name = this.sessions.find(s => s.id === this.currentId)?.title;
		document.title = `${unread > 0 ? `(${unread}) ` : ""}${name ? `${name} — ` : ""}omp-ws`;
	}

	private checkFinished(summary: SessionSummary): void {
		const prev = this.prevStatus[summary.id];
		this.prevStatus[summary.id] = summary.status;
		const finished = (prev === "running" || prev === "waiting") && (summary.status === "idle" || summary.status === "waiting");
		if (!finished || prev === summary.status) return;
		if (!document.hidden && summary.id === this.currentId) return;
		if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
		const body = summary.status === "waiting" ? "needs your input" : "finished";
		try {
			const n = new Notification(summary.title || "omp-ws", { body: `Session ${body}.`, tag: `ompws-${summary.id}` });
			n.onclick = () => {
				window.focus();
				this.selectSession(summary.id);
			};
		} catch {
			/* notification construction can throw on some platforms */
		}
	}

	/** Called on the first user gesture (send). */
	ensureNotificationPermission(): void {
		if (typeof Notification !== "undefined" && Notification.permission === "default") {
			void Notification.requestPermission();
		}
	}

	// -- misc UI ----------------------------------------------------------------

	toast(level: Toast["level"], message: string): void {
		const id = ++this.toastSeq;
		this.toasts = [...this.toasts, { id, level, message }];
		this.touch();
		setTimeout(() => {
			this.toasts = this.toasts.filter(t => t.id !== id);
			this.touch();
		}, 6_000);
	}

	dismissToast(id: number): void {
		this.toasts = this.toasts.filter(t => t.id !== id);
		this.touch();
	}

	toggleSidebar(): void {
		this.sidebarCollapsed = !this.sidebarCollapsed;
		localStorage.setItem(SIDEBAR_KEY, this.sidebarCollapsed ? "1" : "0");
		this.touch();
	}

	toggleFoldedGroup(): void {
		this.foldedOpen = !this.foldedOpen;
		localStorage.setItem(FOLDED_KEY, this.foldedOpen ? "1" : "0");
		this.touch();
	}

	setSplit(px: number): void {
		this.splitPx = px;
		localStorage.setItem(SPLIT_KEY, String(Math.round(px)));
		this.touch();
	}

	currentPendingUi(): UiRequest[] {
		return this.snapshot?.pendingUi ?? [];
	}
}

export const app = new App();
