// Test doubles for the Feishu bridge: fake hub/session, fake Lark transport,
// manual clock. No network, no omp processes.
import type { CommandOrigin, SessionHandle, SessionHub, WorkspaceCommandHandler } from "../../src/server/hub-types.ts";
import type { ClientCommand, CreateSessionRequest, ImageContent, SessionEvent, SessionSnapshot, SessionSummary } from "../../src/shared/protocol.ts";
import type { Clock } from "../../src/feishu/bridge.ts";
import type { CardActionReply, FeishuCardAction, FeishuIncomingMessage, LarkTransport, TransportHandlers } from "../../src/feishu/transport.ts";
import type { JsonRecord } from "../../src/shared/messages.ts";

export function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
	return {
		id,
		ompSessionId: id,
		historyToken: `${id}-initial`,
		title: `session ${id}`,
		cwd: "/tmp",
		status: "idle",
		createdAt: 1,
		lastActivityAt: 1,
		pendingUi: 0,
		queued: 0,
		...overrides,
	};
}

export class FakeSession implements SessionHandle {
	readonly commands: { cmd: ClientCommand; origin?: CommandOrigin }[] = [];
	commandResult: unknown = undefined;
	commandError: Error | null = null;
	summaryData: SessionSummary;
	private readonly listeners = new Set<(event: SessionEvent) => void>();

	constructor(
		readonly id: string,
		overrides: Partial<SessionSummary> = {},
	) {
		this.summaryData = makeSummary(id, overrides);
	}

	summary(): SessionSummary {
		return this.summaryData;
	}

	async snapshot(): Promise<SessionSnapshot> {
		return this.currentSnapshot();
	}

	currentSnapshot(): SessionSnapshot {
		return {
			summary: this.summaryData,
			messages: [],
			hasMore: false,
			streaming: null,
			runningTools: [],
			pendingUi: [],
			state: null,
			subagents: [],
			canvas: null,
			commands: [],
		};
	}

	subscribe(listener: (event: SessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async command(cmd: ClientCommand, origin?: CommandOrigin): Promise<unknown> {
		this.commands.push({ cmd, origin });
		if (this.commandError) throw this.commandError;
		return this.commandResult;
	}

	emit(event: SessionEvent): void {
		for (const listener of [...this.listeners]) listener(event);
	}

	get subscriberCount(): number {
		return this.listeners.size;
	}
}

export class FakeHub implements SessionHub {
	readonly sessions = new Map<string, FakeSession>();
	readonly commands = new Map<string, WorkspaceCommandHandler>();
	readonly feishuLinked: [string, boolean][] = [];
	url: string | undefined;

	add(session: FakeSession): FakeSession {
		this.sessions.set(session.id, session);
		return session;
	}

	list(): SessionSummary[] {
		return [...this.sessions.values()].map((s) => s.summary());
	}

	get(id: string): SessionHandle | undefined {
		return this.sessions.get(id);
	}

	async create(_request: CreateSessionRequest): Promise<SessionHandle> {
		throw new Error("not used in feishu tests");
	}

	async close(_id: string): Promise<void> {}

	onSessionsChanged(): () => void {
		return () => {};
	}

	registerCommand(name: string, handler: WorkspaceCommandHandler): void {
		this.commands.set(name, handler);
	}

	setFeishuLinked(id: string, linked: boolean): void {
		this.feishuLinked.push([id, linked]);
		const session = this.sessions.get(id);
		if (session) session.summaryData.feishuLinked = linked;
	}

	publicUrl(): string | undefined {
		return this.url;
	}
}

export class FakeTransport implements LarkTransport {
	handlers: TransportHandlers | null = null;
	started = false;
	stopped = false;
	readonly texts: { chatId: string; text: string }[] = [];
	readonly sentCards: { messageId: string; chatId: string; card: JsonRecord }[] = [];
	readonly patches: { messageId: string; card: JsonRecord }[] = [];
	readonly imageRequests: { messageId: string; fileKey: string }[] = [];
	private nextId = 1;

	async start(handlers: TransportHandlers): Promise<void> {
		this.handlers = handlers;
		this.started = true;
	}

	async stop(): Promise<void> {
		this.stopped = true;
	}

	async sendCard(chatId: string, card: JsonRecord): Promise<string> {
		const messageId = `om_${this.nextId++}`;
		this.sentCards.push({ messageId, chatId, card });
		return messageId;
	}

	async patchCard(messageId: string, card: JsonRecord): Promise<void> {
		this.patches.push({ messageId, card });
	}

	async sendText(chatId: string, text: string): Promise<void> {
		this.texts.push({ chatId, text });
	}

	async downloadImage(messageId: string, fileKey: string): Promise<ImageContent> {
		this.imageRequests.push({ messageId, fileKey });
		return { type: "image", mimeType: "image/png", data: "ZmFrZS1pbWFnZQ==" };
	}

	message(partial: Partial<FeishuIncomingMessage> & { chatId: string }): Promise<void> {
		if (!this.handlers) throw new Error("transport not started");
		const msg: FeishuIncomingMessage = {
			messageId: partial.messageId ?? `in_${this.nextId++}`,
			chatId: partial.chatId,
			chatType: partial.chatType ?? "p2p",
			senderId: partial.senderId ?? "ou_user",
			senderType: partial.senderType ?? "user",
			messageType: partial.messageType ?? "text",
			content: partial.content ?? JSON.stringify({ text: "" }),
		};
		return this.handlers.onMessage(msg);
	}

	text(chatId: string, text: string, messageId?: string): Promise<void> {
		return this.message({ chatId, content: JSON.stringify({ text }), ...(messageId ? { messageId } : {}) });
	}

	cardAction(action: Partial<FeishuCardAction> & { chatId: string }): Promise<CardActionReply | undefined> {
		if (!this.handlers) throw new Error("transport not started");
		return this.handlers.onCardAction({ value: {}, ...action });
	}

	lastText(): string {
		return this.texts[this.texts.length - 1]?.text ?? "";
	}

	lastCard(): JsonRecord {
		const patch = this.patches[this.patches.length - 1];
		if (patch) return patch.card;
		return this.sentCards[this.sentCards.length - 1]?.card ?? {};
	}
}

interface FakeTimer {
	at: number;
	fn: () => void;
}

export class FakeClock implements Clock {
	time = 1_000_000;
	private timers: FakeTimer[] = [];

	now(): number {
		return this.time;
	}

	setTimeout(fn: () => void, ms: number): unknown {
		const timer: FakeTimer = { at: this.time + ms, fn };
		this.timers.push(timer);
		return timer;
	}

	clearTimeout(timer: unknown): void {
		this.timers = this.timers.filter((t) => t !== timer);
	}

	advance(ms: number): void {
		const target = this.time + ms;
		for (;;) {
			let due: FakeTimer | null = null;
			for (const timer of this.timers) {
				if (timer.at <= target && (due === null || timer.at < due.at)) due = timer;
			}
			if (!due) break;
			this.timers = this.timers.filter((t) => t !== due);
			this.time = due.at;
			due.fn();
		}
		this.time = target;
	}
}

/** Lets promise chains (card send/patch queues) settle. */
export function settle(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, 0);
	return promise;
}
