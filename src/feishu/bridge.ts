// FeishuBridge: links Feishu chats to workspace sessions, streams turns as
// interactive cards, and routes bot commands / card actions back into the hub.
import type { SessionHandle, SessionHub, CommandOrigin } from "../server/hub-types.ts";
import { WorkspaceError } from "../server/hub-types.ts";
import type { ImageContent, SessionEvent, UiRequest, UiResponse } from "../shared/protocol.ts";
import { isRecord, type JsonRecord } from "../shared/messages.ts";
import type { FeishuLog } from "./config.ts";
import { buildTurnCard } from "./card.ts";
import { formValueToUiData, parseSimpleForm } from "./form-html.ts";
import { feishuLinksPath, LinkCodes, LinkStore, type FeishuLink } from "./links.ts";
import type { CardActionReply, FeishuCardAction, FeishuIncomingMessage, LarkTransport } from "./transport.ts";
import { TurnTracker } from "./turn.ts";

export const CARD_FLUSH_INTERVAL_MS = 500;
// Base64 alone above this size cannot possibly fit in omp's 64 MiB input record.
const MAX_ENCODED_IMAGE_BYTES = 64 * 1024 * 1024;

export interface Clock {
	now(): number;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(timer: unknown): void;
}

export const realClock: Clock = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export interface BridgeOptions {
	stateDir: string;
	log: FeishuLog;
	clock?: Clock;
}

const HELP_TEXT = [
	"This chat is not linked to an omp-ws session.",
	'In the web workspace, type "/link" in a session, then send the code here:',
	"/link ABC123",
].join("\n");

const LINKED_HELP = "Commands: /link <code>, /unlink, /status, /model [search | number | provider/id[:thinking]], /abort, /restart, /sleep, /wake, /sessions. Anything else is sent to the session as a prompt.";
const MODEL_LIST_LIMIT = 15;
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"]);

interface ModelChoice {
	provider: string;
	id: string;
	thinkingLevel?: string;
	role?: string;
}

/** One linked chat: session subscription, turn tracking, throttled card updates. */
class ChatStream {
	private readonly tracker: TurnTracker;
	private readonly unsubscribe: () => void;
	private turnCard: { id: string | null; latest?: JsonRecord } = { id: null };
	private lastFlushAt = 0;
	private timer: unknown = null;
	private dirty = false;
	private chain: Promise<void> = Promise.resolve();
	private closed = false;

	constructor(
		readonly chatId: string,
		readonly session: SessionHandle,
		private readonly transport: LarkTransport,
		private readonly log: FeishuLog,
		private readonly clock: Clock,
		private readonly webUrl: () => string | undefined,
	) {
		const summary = session.summary();
		this.tracker = new TurnTracker(summary);
		if (summary.status === "running" || summary.status === "waiting" || summary.pendingUi) {
			const snapshot = session.currentSnapshot();
			if (summary.status === "running" || snapshot.streaming || snapshot.runningTools.length) {
				this.tracker.handle({ kind: "omp", frame: { type: "agent_start" } });
				const first = snapshot.messages.findLastIndex(m => m.message.role === "user" && m.message.attribution !== "agent");
				if (first !== -1) for (const message of snapshot.messages.slice(first)) this.tracker.handle({ kind: "message", message });
				if (snapshot.streaming) this.tracker.handle({ kind: "omp", frame: { type: "message_update", assistantMessageEvent: { type: "start", message: snapshot.streaming.message } } });
				for (const t of snapshot.runningTools) this.tracker.handle({ kind: "omp", frame: { type: "tool_execution_start", ...t } });
			}
			this.tracker.handle({ kind: "ui_pending", pendingUi: snapshot.pendingUi });
			this.flushSoon();
		}
		this.unsubscribe = session.subscribe((event) => this.onEvent(event));
	}

	canAbort(messageId: string | undefined): boolean {
		return this.tracker.hasOpenTurn && messageId === this.turnCard.id;
	}

	get pending(): readonly UiRequest[] {
		return this.tracker.pending;
	}

	pendingById(id: string): UiRequest | undefined {
		return this.tracker.pendingById(id);
	}

	setNote(note: string | undefined): void {
		this.tracker.note = note;
	}

	private onEvent(event: SessionEvent): void {
		if (this.closed) return;
		const update = this.tracker.handle(event);
		if (update.turnStarted) this.turnCard = { id: null };
		if (event.kind === "reset" || (event.kind === "summary" && event.summary.status === "suspended")) {
			if (update.changed || this.dirty) this.flushNow();
			if (this.timer !== null) {
				this.clock.clearTimeout(this.timer);
				this.timer = null;
			}
			this.dirty = false;
			this.tracker.clearDisplay();
			this.turnCard = { id: null };
			return;
		}
		if (update.turnEnded) {
			this.flushNow();
			return;
		}
		if (update.changed) this.flushSoon();
	}

	/** Schedules a card update, at most one per CARD_FLUSH_INTERVAL_MS. */
	flushSoon(): void {
		if (this.closed || !this.tracker.shouldDisplay) return;
		this.dirty = true;
		if (this.timer !== null) return;
		const elapsed = this.clock.now() - this.lastFlushAt;
		const delay = Math.max(0, CARD_FLUSH_INTERVAL_MS - elapsed);
		if (delay === 0) {
			this.flush();
			return;
		}
		this.timer = this.clock.setTimeout(() => {
			this.timer = null;
			this.flush();
		}, delay);
	}

	/** Immediate flush (turn completion), bypassing the throttle window. */
	flushNow(): void {
		if (this.closed || !this.tracker.shouldDisplay) return;
		this.dirty = true;
		if (this.timer !== null) {
			this.clock.clearTimeout(this.timer);
			this.timer = null;
		}
		this.flush();
	}

	private flush(): void {
		if (!this.dirty) return;
		this.dirty = false;
		this.lastFlushAt = this.clock.now();
		const target = this.turnCard;
		const alreadyQueued = target.latest !== undefined;
		target.latest = buildTurnCard(this.tracker.model(this.webUrl()));
		if (alreadyQueued) return;
		this.chain = this.chain.then(async () => {
			if (this.closed) return;
			const card = target.latest!;
			delete target.latest;
			try {
				if (target.id === null) target.id = await this.transport.sendCard(this.chatId, card);
				else await this.transport.patchCard(target.id, card);
			} catch (err) {
				this.log("error", `feishu: card update for chat failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		});
	}

	/** Wait until in-flight card sends/patches settle (used by tests and stop()). */
	settle(): Promise<void> {
		return this.chain;
	}

	dispose(): void {
		this.closed = true;
		if (this.timer !== null) {
			this.clock.clearTimeout(this.timer);
			this.timer = null;
		}
		this.unsubscribe();
	}
}

export class FeishuBridge {
	private readonly log: FeishuLog;
	private readonly clock: Clock;
	private readonly linkStore: LinkStore;
	private readonly codes: LinkCodes;
	private readonly streams = new Map<string, ChatStream>();
	private readonly seenMessages = new Map<string, true>();
	/** Last /model listing per chat, so "/model 3" picks its third row. */
	private readonly modelChoices = new Map<string, { sessionId: string; rows: ModelChoice[] }>();
	private offSessions?: () => void;

	constructor(
		private readonly hub: SessionHub,
		private readonly transport: LarkTransport,
		opts: BridgeOptions,
	) {
		this.log = opts.log;
		this.clock = opts.clock ?? realClock;
		this.linkStore = new LinkStore(feishuLinksPath(opts.stateDir));
		this.codes = new LinkCodes(() => this.clock.now());
	}

	async start(): Promise<void> {
		await this.linkStore.load();
		for (const link of [...this.linkStore.list()]) {
			const session = this.hub.get(link.sessionId);
			if (!session) {
				await this.linkStore.remove(link);
				continue;
			}
			this.attach(link.chatId, session);
			this.hub.setFeishuLinked(session.id, true);
		}
		this.offSessions = this.hub.onSessionsChanged(() => {
			for (const [chatId, stream] of this.streams) {
				if (this.hub.get(stream.session.id) === stream.session) continue;
				this.detach(chatId);
				this.codes.revoke(stream.session.id);
				const link = this.linkStore.byChat(chatId);
				if (link?.sessionId === stream.session.id) void this.linkStore.remove(link).catch(() => this.log("error", "feishu: could not persist session removal"));
			}
		});
		this.hub.registerCommand("link", async (session, _args, origin) => {
			if (origin.kind !== "web") throw new WorkspaceError("Mint the link code in the web workspace.");
			const code = this.codes.mint(session.id);
			return `Send "/link ${code}" to the omp-ws bot in Feishu (valid for 10 minutes).`;
		});
		this.hub.registerCommand("unlink", async (session, _args, origin) => {
			this.codes.revoke(session.id);
			const link = this.linkStore.bySession(session.id);
			if (!link) return "This session is not linked to a Feishu chat — nothing to unlink.";
			await this.unlink(link, origin.kind === "feishu" ? undefined : "This chat was unlinked from its omp-ws session.");
			return "Unlinked from the Feishu chat.";
		});
		try {
			await this.transport.start({
				onMessage: (msg) => this.handleMessage(msg),
				onCardAction: (action) => this.handleCardAction(action),
			});
		} catch (err) {
			this.log("error", `feishu: failed to start long connection: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	async stop(): Promise<void> {
		this.offSessions?.();
		for (const stream of this.streams.values()) stream.dispose();
		const settling = [...this.streams.values()].map((s) => s.settle());
		this.streams.clear();
		await Promise.allSettled(settling);
		try {
			await this.transport.stop();
		} catch (err) {
			this.log("warn", `feishu: transport stop failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	private attach(chatId: string, session: SessionHandle): void {
		this.streams.get(chatId)?.dispose();
		const stream = new ChatStream(chatId, session, this.transport, this.log, this.clock, () => {
			const base = this.hub.publicUrl();
			return base ? `${base.replace(/\/+$/, "")}/#${session.id}` : undefined;
		});
		this.streams.set(chatId, stream);
	}

	private detach(chatId: string): void {
		this.streams.get(chatId)?.dispose();
		this.streams.delete(chatId);
	}

	private async unlink(link: FeishuLink, notifyChat?: string): Promise<void> {
		await this.linkStore.remove(link);
		this.codes.revoke(link.sessionId);
		if (this.linkStore.byChat(link.chatId)) return; // a newer binding already owns the stream
		this.detach(link.chatId);
		this.hub.setFeishuLinked(link.sessionId, false);
		if (notifyChat) await this.sendTextSafe(link.chatId, notifyChat);
	}

	private async sendTextSafe(chatId: string, text: string): Promise<void> {
		try {
			await this.transport.sendText(chatId, text);
		} catch (err) {
			this.log("error", `feishu: send text failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	// ----------------------------------------------------------------------
	// Inbound chat messages
	// ----------------------------------------------------------------------

	async handleMessage(msg: FeishuIncomingMessage): Promise<void> {
		if (msg.senderType !== undefined && msg.senderType !== "user") return; // bot/app echoes
		if (this.seenMessages.has(msg.messageId)) return; // redelivered event
		this.seenMessages.set(msg.messageId, true);
		if (this.seenMessages.size > 500) {
			const oldest = this.seenMessages.keys().next().value;
			if (oldest !== undefined) this.seenMessages.delete(oldest);
		}

		const { text, imageKeys } = extractContent(msg);
		const trimmed = text.trim();
		const link = this.linkStore.byChat(msg.chatId);

		const linkMatch = /^\/link(?:\s+([\s\S]*))?$/i.exec(trimmed);
		if (linkMatch) {
			await this.handleBotLink(msg.chatId, linkMatch[1] ?? "");
			return;
		}
		if (!link) {
			await this.sendTextSafe(msg.chatId, HELP_TEXT);
			return;
		}
		const session = this.hub.get(link.sessionId);
		if (!session || this.streams.get(msg.chatId)?.session !== session) {
			await this.unlink(link);
			await this.sendTextSafe(msg.chatId, "The linked session no longer exists; this chat was unlinked.");
			return;
		}
		const origin: CommandOrigin = { kind: "feishu", chatId: msg.chatId, userId: msg.senderId };

		if (trimmed === "/unlink") {
			await this.unlink(link);
			await this.sendTextSafe(msg.chatId, "Unlinked. This chat no longer controls a session.");
			return;
		}
		if (trimmed === "/status") {
			const s = session.summary();
			const parts = [`${s.title} — ${s.status}`];
			if (s.model) parts.push(`model ${s.model.provider}/${s.model.id}`);
			if (s.contextPercent !== undefined) parts.push(`ctx ${Math.round(s.contextPercent)}%`);
			parts.push(`cwd ${s.cwd}`);
			await this.sendTextSafe(msg.chatId, parts.join("\n"));
			return;
		}
		if (trimmed === "/sessions") {
			const lines = this.hub.list().map((s) => `• ${s.title} [${s.status}]${s.feishuLinked ? " ⚭" : ""}`);
			await this.sendTextSafe(msg.chatId, lines.length > 0 ? lines.join("\n") : "No sessions.");
			return;
		}
		if (trimmed === "/abort") {
			try {
				await session.command({ type: "abort" }, origin);
				await this.sendTextSafe(msg.chatId, "Abort requested.");
			} catch (err) {
				await this.sendTextSafe(msg.chatId, `⚠ ${errorMessage(err)}`);
			}
			return;
		}
		const restartMatch = /^\/restart(?:\s+([\s\S]*))?$/i.exec(trimmed);
		if (restartMatch) {
			if (restartMatch[1]?.trim() || imageKeys.length > 0) {
				await this.sendTextSafe(msg.chatId, "Use /restart without arguments or attachments.");
				return;
			}
			try {
				await session.command({ type: "restart" }, origin);
				await this.sendTextSafe(msg.chatId, "Session restarted.");
			} catch (err) {
				await this.sendTextSafe(msg.chatId, `⚠ ${errorMessage(err)}`);
			}
			return;
		}
		const sleepMatch = /^\/(?:sleep|suspend)(?:\s+([\s\S]*))?$/i.exec(trimmed);
		if (sleepMatch) {
			if (sleepMatch[1]?.trim() || imageKeys.length > 0) {
				await this.sendTextSafe(msg.chatId, "Use /sleep without arguments or attachments.");
				return;
			}
			try {
				const res = await session.command({ type: "suspend" }, origin);
				const warning = isRecord(res) && typeof res.warning === "string" ? res.warning : undefined;
				await this.sendTextSafe(msg.chatId, warning ? `⚠ ${warning}` : "Session closed (process stopped; kept in sidebar).");
			} catch (err) {
				await this.sendTextSafe(msg.chatId, `⚠ ${errorMessage(err)}`);
			}
			return;
		}
		const wakeMatch = /^\/wake(?:\s+([\s\S]*))?$/i.exec(trimmed);
		if (wakeMatch) {
			if (wakeMatch[1]?.trim() || imageKeys.length > 0) {
				await this.sendTextSafe(msg.chatId, "Use /wake without arguments or attachments.");
				return;
			}
			try {
				await session.command({ type: "wake" }, origin);
				await this.sendTextSafe(msg.chatId, "Session woken.");
			} catch (err) {
				await this.sendTextSafe(msg.chatId, `⚠ ${errorMessage(err)}`);
			}
			return;
		}
		const modelMatch = /^\/(?:models?|switch)(?:\s+([\s\S]*))?$/i.exec(trimmed);
		if (modelMatch) {
			if (imageKeys.length > 0) await this.sendTextSafe(msg.chatId, "Use /model without attachments.");
			else await this.handleModel(msg.chatId, session, origin, (modelMatch[1] ?? "").trim());
			return;
		}
		if (/^\/btw(?:\s|$)/i.test(trimmed)) {
			await this.sendTextSafe(msg.chatId, "Side questions (/btw) are only available in the web workspace.");
			return;
		}
		if (trimmed === "/help") {
			await this.sendTextSafe(msg.chatId, LINKED_HELP);
			return;
		}

		// Moving the leaf during download changes the intended conversation context, not its ID.
		const { ompSessionId: expectedSessionId, historyToken: expectedHistoryToken } = session.summary();
		const images: ImageContent[] = [];
		let encodedBytes = 0;
		for (const key of imageKeys) {
			try {
				const image = await this.transport.downloadImage(msg.messageId, key);
				encodedBytes += image.data.length;
				if (encodedBytes > MAX_ENCODED_IMAGE_BYTES) {
					await this.sendTextSafe(msg.chatId, "Combined attachments exceed the session limit. The prompt was not sent.");
					return;
				}
				images.push(image);
			} catch (err) {
				this.log("error", `feishu: image download failed: ${err instanceof Error ? err.message : String(err)}`);
				await this.sendTextSafe(msg.chatId, "Could not download the attachment. The prompt was not sent.");
				return;
			}
		}
		if (!trimmed && images.length === 0) {
			await this.sendTextSafe(msg.chatId, "Unsupported message type. Send text or images, or /help.");
			return;
		}
		try {
			if (this.linkStore.byChat(msg.chatId) !== link || this.streams.get(msg.chatId)?.session !== session) return;
			const result = await session.command({ type: "prompt", text: trimmed, expectedSessionId, expectedHistoryToken, ...(images.length ? { images } : {}) }, origin);
			if (isRecord(result) && typeof result.notice === "string") await this.sendTextSafe(msg.chatId, result.notice);
		} catch (err) {
			await this.sendTextSafe(msg.chatId, `⚠ ${errorMessage(err)}`);
		}
	}

	private async handleBotLink(chatId: string, code: string): Promise<void> {
		if (!code) {
			await this.sendTextSafe(chatId, 'Usage: /link <code> — get a code by typing "/link" in a web session.');
			return;
		}
		const sessionId = this.codes.consume(code);
		if (!sessionId) {
			await this.sendTextSafe(chatId, "Invalid or expired link code. Mint a new one with /link in the web session.");
			return;
		}
		const session = this.hub.get(sessionId);
		if (!session) {
			await this.sendTextSafe(chatId, "That session no longer exists.");
			return;
		}
		const removed = await this.linkStore.link(chatId, sessionId, this.clock.now());
		for (const old of removed) {
			this.detach(old.chatId);
			if (old.sessionId !== sessionId) this.hub.setFeishuLinked(old.sessionId, false);
		}
		this.attach(chatId, session);
		this.hub.setFeishuLinked(sessionId, true);
		for (const old of removed) if (old.chatId !== chatId) await this.sendTextSafe(old.chatId, "This chat was unlinked (the session was linked elsewhere).");
		await this.sendTextSafe(chatId, `Linked to "${session.summary().title}". ${LINKED_HELP}`);
	}

	/** Lists models matching `arg`, or switches this session's model (session-only, nothing persisted). */
	private async handleModel(chatId: string, session: SessionHandle, origin: CommandOrigin, arg: string): Promise<void> {
		try {
			let choice: ModelChoice | undefined;
			if (/^\d+$/.test(arg)) {
				const saved = this.modelChoices.get(chatId);
				choice = saved?.sessionId === session.id ? saved.rows[Number(arg) - 1] : undefined;
				if (!choice) {
					await this.sendTextSafe(chatId, `No model #${arg} in the last list. Send /model to list models.`);
					return;
				}
			} else {
				choice = parseModelSpec(arg);
			}
			if (choice) {
				const res = await session.command({
					type: "set_model",
					provider: choice.provider,
					modelId: choice.id,
					...(choice.thinkingLevel ? { thinkingLevel: choice.thinkingLevel } : {}),
					...(choice.role ? { role: choice.role } : {}),
				}, origin);
				const provider = isRecord(res) && typeof res.provider === "string" ? res.provider : choice.provider;
				const id = isRecord(res) && typeof res.id === "string" ? res.id : choice.id;
				await this.sendTextSafe(chatId, `Model switched to ${provider}/${id}${choice.thinkingLevel ? ` (thinking ${choice.thinkingLevel})` : ""} for this session.`);
				return;
			}
			const data = await session.command({ type: "model_picker", ...(arg ? { query: arg } : {}), limit: MODEL_LIST_LIMIT }, origin);
			const rows = isRecord(data) && Array.isArray(data.rows) ? data.rows.filter(isRecord) : [];
			const choices: ModelChoice[] = [];
			const lines: string[] = [];
			for (const row of rows) {
				if (typeof row.provider !== "string" || typeof row.id !== "string") continue;
				choices.push({
					provider: row.provider,
					id: row.id,
					...(typeof row.thinkingLevel === "string" ? { thinkingLevel: row.thinkingLevel } : {}),
					...(typeof row.role === "string" ? { role: row.role } : {}),
				});
				const name = typeof row.name === "string" && row.name !== row.id ? ` — ${row.name}` : "";
				lines.push(`${choices.length}. ${row.provider}/${row.id}${name}${row.current === true ? " ← current" : ""}`);
			}
			const model = session.summary().model;
			const current = model ? `Current: ${model.provider}/${model.id}` : "Current model unknown.";
			if (choices.length === 0) {
				this.modelChoices.delete(chatId);
				await this.sendTextSafe(chatId, `${current}\nNo models match "${arg}".`);
				return;
			}
			this.modelChoices.set(chatId, { sessionId: session.id, rows: choices });
			const total = isRecord(data) && typeof data.total === "number" ? data.total : choices.length;
			const more = total > choices.length ? `\n(${total - choices.length} more; narrow with /model <search>)` : "";
			await this.sendTextSafe(chatId, `${current}\n${lines.join("\n")}${more}\nSwitch: /model <number> or /model provider/id[:thinking]`);
		} catch (err) {
			await this.sendTextSafe(chatId, `⚠ ${errorMessage(err)}`);
		}
	}

	// ----------------------------------------------------------------------
	// Card actions
	// ----------------------------------------------------------------------

	async handleCardAction(action: FeishuCardAction): Promise<CardActionReply | undefined> {
		const chatId = action.chatId ?? "";
		const link = chatId ? this.linkStore.byChat(chatId) : undefined;
		const stream = chatId ? this.streams.get(chatId) : undefined;
		if (!link || !stream) return { toast: { type: "warning", content: "This card is no longer linked to a session." } };
		const session = this.hub.get(link.sessionId);
		if (!session || stream.session !== session) return { toast: { type: "warning", content: "The linked session no longer exists." } };
		const origin: CommandOrigin = { kind: "feishu", chatId, userId: action.operatorId };
		const value = action.value;
		const kind = typeof value.a === "string" ? value.a : "";

		if (kind === "abort") {
			if (!stream.canAbort(action.messageId)) return { toast: { type: "warning", content: "This turn is no longer active." } };
			try {
				await session.command({ type: "abort" }, origin);
				return { toast: { type: "info", content: "Aborting…" } };
			} catch (err) {
				return { toast: { type: "error", content: errorMessage(err) } };
			}
		}
		if (kind !== "ui") return undefined;

		const uiId = typeof value.ui === "string" ? value.ui : "";
		const request = stream.pendingById(uiId);
		if (!request) return { toast: { type: "warning", content: "This request is no longer pending." } };
		const response = buildUiResponse(request, value, action.formValue);
		if (!response) return { toast: { type: "error", content: "Could not read the submitted values." } };
		try {
			await session.command({ type: "ui_response", response }, origin);
			return { toast: { type: "success", content: "Submitted." } };
		} catch (err) {
			if (err instanceof WorkspaceError && err.code === "ui_already_answered") {
				stream.setNote("ℹ️ Answered in another client.");
				stream.flushSoon();
				return { toast: { type: "warning", content: "Already answered in another client." } };
			}
			return { toast: { type: "error", content: errorMessage(err) } };
		}
	}
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Parses an exact `provider/id[:thinking]` model reference; anything else is a search. */
export function parseModelSpec(spec: string): ModelChoice | undefined {
	if (/\s/.test(spec)) return undefined;
	const slash = spec.indexOf("/");
	if (slash <= 0 || slash === spec.length - 1) return undefined;
	const provider = spec.slice(0, slash);
	let id = spec.slice(slash + 1);
	let thinkingLevel: string | undefined;
	const colon = id.lastIndexOf(":");
	if (colon > 0 && THINKING_LEVELS.has(id.slice(colon + 1).toLowerCase())) {
		thinkingLevel = id.slice(colon + 1).toLowerCase();
		id = id.slice(0, colon);
	}
	return { provider, id, ...(thinkingLevel ? { thinkingLevel } : {}) };
}

/** Builds the omp UiResponse for a card action on a pending request. */
export function buildUiResponse(request: UiRequest, value: JsonRecord, formValue: JsonRecord | undefined): UiResponse | null {
	const kind = typeof value.kind === "string" ? value.kind : "";
	switch (kind) {
		case "cancel":
			return { id: request.id, cancelled: true };
		case "confirm":
			if (request.method !== "confirm") return null;
			return { id: request.id, confirmed: value.v === 1 };
		case "select": {
			if (request.method !== "select" || typeof value.v !== "number") return null;
			const option = request.options[value.v];
			return option === undefined ? null : { id: request.id, value: option };
		}
		case "select_form": {
			if (request.method !== "select" || !isRecord(formValue)) return null;
			const raw = formValue.choice;
			const index = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : typeof raw === "number" ? raw : NaN;
			const option = Number.isInteger(index) ? request.options[index] : undefined;
			return option === undefined ? null : { id: request.id, value: option };
		}
		case "form": {
			if (request.method !== "form" || !isRecord(formValue)) return null;
			const parsed = parseSimpleForm(request.html);
			if (!parsed) return null;
			const data = formValueToUiData(parsed.fields, formValue);
			return data ? { id: request.id, data } : null;
		}
		default:
			return null;
	}
}

/** Extracts plain text and image keys from a Feishu message's raw content. */
export function extractContent(msg: FeishuIncomingMessage): { text: string; imageKeys: string[] } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(msg.content);
	} catch {
		return { text: "", imageKeys: [] };
	}
	if (!isRecord(parsed)) return { text: "", imageKeys: [] };
	if (msg.messageType === "text") {
		const text = typeof parsed.text === "string" ? parsed.text : "";
		// Strip @mention placeholders (e.g. "@_user_1") Feishu embeds in group texts.
		return { text: text.replace(/@_user_\d+\s?/g, "").trim(), imageKeys: [] };
	}
	if (msg.messageType === "image") {
		const key = typeof parsed.image_key === "string" ? parsed.image_key : "";
		return { text: "", imageKeys: key ? [key] : [] };
	}
	if (msg.messageType === "post") {
		const textParts: string[] = [];
		const imageKeys: string[] = [];
		const post = "content" in parsed || "title" in parsed ? parsed : [parsed.zh_cn, parsed.en_us, parsed.ja_jp, ...Object.values(parsed)].find(isRecord);
		const title = typeof post?.title === "string" ? post.title : "";
		if (title) textParts.push(title);
		const content = post?.content;
		if (Array.isArray(content)) {
			for (const line of content) {
				if (!Array.isArray(line)) continue;
				const lineParts: string[] = [];
				for (const run of line) {
					if (!isRecord(run)) continue;
					if (run.tag === "text" && typeof run.text === "string") lineParts.push(run.text);
					else if (run.tag === "a" && typeof run.text === "string") lineParts.push(run.text);
					else if (run.tag === "img" && typeof run.image_key === "string") imageKeys.push(run.image_key);
				}
				if (lineParts.length > 0) textParts.push(lineParts.join(""));
			}
		}
		return { text: textParts.join("\n"), imageKeys };
	}
	return { text: "", imageKeys: [] };
}
