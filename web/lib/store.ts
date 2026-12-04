// App store + WebSocket client. One singleton `app`; components re-render via
// `app.listen` (rAF-coalesced notifications).
import type {
	AssistantMessage,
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
} from "../../src/shared/protocol.ts";
import { MAX_WS_COMMAND_BYTES, WS_PATH } from "../../src/shared/protocol.ts";
import { applyAssistantDelta, isRecord } from "../../src/shared/messages.ts";
import type { AssistantDeltaEvent } from "../../src/shared/protocol.ts";
import { api } from "./api.ts";
import { MessageEdit } from "./message-edit.ts";
import { RewindPicker, RewindOutcomeUnknown } from "./rewind.ts";

export type ConnState = "boot" | "login" | "connecting" | "open" | "closed";

export type BoardTab = "canvas" | "files" | "git" | "viewer";

type Modal = { kind: "model"; query: string } | { kind: "preset"; expectedSessionId: string | null } | { kind: "effort" } | RewindPicker | { kind: "agents"; selected?: string } | { kind: "new-session"; resumeOnly?: boolean };

interface ComposerDraft {
	text: string;
	images: ImageContent[];
	focusRequested: boolean;
}

export type ViewerTarget =
	| { type: "file"; path: string; line?: number; endLine?: number }
	| { type: "diff"; rev: string; path?: string };

export interface BoardState {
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
const SPLIT_KEY = "ompws.split";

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

function branchMutation(type: ClientCommand["type"]): boolean {
	return type === "rewind" || type === "resend_message";
}

function unknownBranchOutcome(type: ClientCommand["type"], detail: string): RewindOutcomeUnknown {
	const action = type === "rewind" ? "Rewind" : "Edited send";
	return new RewindOutcomeUnknown(`${action} outcome is unknown: ${detail}. Inspect the current conversation before trying again.`);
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
	/** Native owner of the last installed transcript, never overwritten by a state/summary event. */
	transcriptSessionId: string | null = null;

	boards: Record<string, BoardState> = {};
	toasts: Toast[] = [];
	/** Unsent input belongs to the workspace tab, including while its composer is unmounted. */
	private drafts = new Map<string, ComposerDraft>();
	readonly messageEdits = new Map<string, MessageEdit>();

	sidebarCollapsed = localStorage.getItem(SIDEBAR_KEY) === "1";
	mobilePane: "chat" | "board" = "chat";
	splitPx = Number(localStorage.getItem(SPLIT_KEY)) || 0;

	modal: Modal | null = null;
	phoneSidebar = false;

	private ws: WebSocket | null = null;
	private attempts = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private pingTimer: ReturnType<typeof setInterval> | null = null;
	private pending: Record<string, PendingCmd> = {};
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
			if (this.currentId) this.send({ t: "subscribe", sessionId: this.currentId });
			clearInterval(this.pingTimer ?? undefined);
			this.pingTimer = setInterval(() => this.send({ t: "ping" }), 30_000);
			this.touch();
		};
		ws.onmessage = event => {
			if (typeof event.data !== "string") return;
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
			if (this.pingTimer) {
				clearInterval(this.pingTimer);
				this.pingTimer = null;
			}
			for (const [reqId, p] of Object.entries(this.pending)) {
				clearTimeout(p.timer);
				p.reject(branchMutation(p.type) ? unknownBranchOutcome(p.type, "connection lost after dispatch") : new Error("connection lost"));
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
						this.snapshot = null;
						this.modal = null;
						this.transcriptSessionId = null;
						this.drafts.clear();
						this.messageEdits.clear();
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
		if (cmd.type === "prompt" && !this.isDisplayedSession(sessionId, cmd.expectedSessionId)) {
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
		// Native before_branch hooks can legitimately wait for a human indefinitely.
		const timer = branchMutation(cmd.type) ? undefined : window.setTimeout(() => {
			delete this.pending[reqId];
			reject(new Error(`command ${cmd.type} timed out`));
		}, 600_000);
		this.pending[reqId] = { resolve, reject, timer, type: cmd.type };
		return promise;
	}

	/** cmd() + toast on failure, for fire-and-forget UI actions. */
	run(cmd: ClientCommand, sessionId = this.currentId): void {
		this.cmd(cmd, sessionId).catch(err => this.toast("error", err instanceof Error ? err.message : String(err)));
	}

	isDisplayedSession(workspaceId: string, nativeId: string | null | undefined): boolean {
		return !!nativeId && this.currentId === workspaceId && this.transcriptSessionId === nativeId && this.snapshot?.summary.ompSessionId === nativeId
			&& (!this.snapshot.state?.sessionId || this.snapshot.state.sessionId === nativeId);
	}

	// -- frames ---------------------------------------------------------------

	private handleFrame(frame: ServerFrame): void {
		switch (frame.t) {
			case "hello":
				this.version = frame.version;
				this.authenticated = frame.user.authenticated;
				this.passwordRequired = frame.user.passwordRequired;
				if (frame.user.passwordRequired && !frame.user.authenticated) {
					this.conn = "login";
					this.ws?.close();
				}
				break;
			case "sessions": {
				this.sessions = frame.sessions;
				for (const id of this.drafts.keys()) if (!frame.sessions.some(s => s.id === id)) this.drafts.delete(id);
				for (const id of this.messageEdits.keys()) if (!frame.sessions.some(s => s.id === id)) this.messageEdits.delete(id);
				const current = frame.sessions.find(s => s.id === this.currentId);
				if (current && this.snapshot) this.snapshot.summary = current;
				if (this.currentId && !current) {
					this.send({ t: "unsubscribe", sessionId: this.currentId });
					this.currentId = this.snapshot = this.transcriptSessionId = null;
					if (this.modal?.kind !== "new-session") this.modal = null;
				}
				for (const s of frame.sessions) this.checkFinished(s);
				if (!this.currentId) {
					const fromHash = location.hash.replace(/^#\/?/, "");
					const target = frame.sessions.find(s => s.id === fromHash) ?? frame.sessions[0];
					if (target) this.selectSession(target.id);
				}
				this.updateTitle();
				break;
			}
			case "snapshot":
				if (frame.sessionId === this.currentId) {
					this.snapshot = frame.snapshot;
					this.transcriptSessionId = frame.snapshot.summary.ompSessionId;
					this.markSeen(frame.sessionId);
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
					else if (branchMutation(pending.type) && frame.code === "rewind_unknown") pending.reject(unknownBranchOutcome(pending.type, frame.error));
					else pending.reject(new Error(frame.error));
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
				if (snap) this.appendMessage(snap, event.message);
				if (!document.hidden) this.markSeen(sessionId);
				break;
			case "state":
				if (snap) snap.state = event.state;
				break;
			case "subagents":
				if (snap) snap.subagents = event.subagents;
				break;
			case "canvas": {
				if (snap) snap.canvas = event.canvas;
				const board = this.board(sessionId);
				if (!board.sawCanvas) {
					board.sawCanvas = true;
					board.tab = "canvas";
				} else if (board.tab !== "canvas") {
					board.canvasBadge = true;
				}
				break;
			}
			case "ui_pending":
				if (snap) {
					snap.pendingUi = event.pendingUi;
					snap.summary.pendingUi = event.pendingUi.length;
				}
				break;
			case "summary":
				if (snap) snap.summary = event.summary;
				break;
			case "history":
			case "reset":
				this.transcriptSessionId = null;
				this.send({ t: "subscribe", sessionId });
				break;
			case "notice":
				this.toast(event.level, event.message);
				break;
		}
	}

	private applyOmpFrame(snap: SessionSnapshot, frame: { type: string; [k: string]: unknown }): void {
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
				const toolCallId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
				snap.runningTools = snap.runningTools.map(t => (t.toolCallId === toolCallId ? { ...t, partial: frame.partialResult } : t));
				break;
			}
			case "tool_execution_end": {
				const toolCallId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
				snap.runningTools = snap.runningTools.filter(t => t.toolCallId !== toolCallId);
				break;
			}
			case "agent_end":
			case "turn_end":
				snap.runningTools = [];
				break;
		}
	}

	private appendMessage(snap: SessionSnapshot, message: DisplayMessage): void {
		if (snap.messages.some(m => m.index === message.index)) return;
		snap.messages = [...snap.messages, message].sort((a, b) => a.index - b.index);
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
		if (this.currentId) this.send({ t: "unsubscribe", sessionId: this.currentId });
		this.currentId = id;
		this.snapshot = null;
		this.transcriptSessionId = null;
		if (this.modal?.kind !== "new-session") this.modal = null;
		this.mobilePane = "chat";
		this.phoneSidebar = false;
		location.hash = `#/${id}`;
		this.send({ t: "subscribe", sessionId: id });
		this.markSeen(id);
		this.touch();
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

	board(sessionId: string): BoardState {
		let board = this.boards[sessionId];
		if (!board) {
			board = { tab: "files", filesPath: null, showHidden: false, viewer: null, canvasBadge: false, sawCanvas: false };
			this.boards[sessionId] = board;
		}
		return board;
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
		const board = this.board(this.currentId);
		board.viewer = target;
		board.tab = "viewer";
		this.mobilePane = "board";
		this.touch();
	}

	openMessageEdit(workspaceId: string, sourceSessionId: string | null, row: DisplayMessage): void {
		if (!row.editKey || !sourceSessionId || this.messageEdits.has(workspaceId)) return;
		const edit = new MessageEdit(this, workspaceId, sourceSessionId, row.index, row.editKey);
		if (!edit.atSource) return;
		this.messageEdits.set(workspaceId, edit);
		this.touch();
		void edit.load();
	}

	openRewind(): void {
		if (!this.currentId || this.modal?.kind === "rewind") return;
		if (this.messageEdits.get(this.currentId)?.phase === "sending") {
			this.toast("warning", "Wait for the edited message to finish branching before starting Rewind.");
			return;
		}
		if (this.snapshot?.pendingUi.length) {
			this.toast("warning", "Answer the pending omp request before starting a rewind.");
			return;
		}
		const picker = new RewindPicker(this, this.currentId);
		this.setModal(picker);
		void picker.load();
	}

	setModal(modal: Modal | null): void {
		if (modal && this.modal?.kind === "rewind" && this.modal.view.phase === "applying") {
			this.toast("warning", "Answer the pending rewind request or close Rewind before opening another picker.");
			return;
		}
		this.modal = modal;
		if (modal) this.phoneSidebar = false;
		this.touch();
	}

	draftFor(id: string): ComposerDraft {
		let draft = this.drafts.get(id);
		if (!draft) {
			draft = { text: "", images: [], focusRequested: false };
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

	toggleSidebar(): void {
		this.sidebarCollapsed = !this.sidebarCollapsed;
		localStorage.setItem(SIDEBAR_KEY, this.sidebarCollapsed ? "1" : "0");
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
