import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CanvasManager } from "../../src/server/canvas.ts";
import { OmpSessionStore } from "../../src/server/omp-sessions.ts";
import { WorkspaceError, type WorkspaceCommandHandler } from "../../src/server/hub-types.ts";
import { WorkspaceSession, type SessionRecord } from "../../src/server/session.ts";
import { isRecord } from "../../src/shared/messages.ts";
import type { ClientCommand, DisplayMessage, MessageEditSource, SessionEvent, SessionSummary } from "../../src/shared/protocol.ts";

const FAKE_OMP = new URL("../fixtures/fake-omp.ts", import.meta.url).pathname;

interface Harness {
	session: WorkspaceSession;
	events: SessionEvent[];
	stateDir: string;
	waitForEvent(predicate: (event: SessionEvent) => boolean, timeoutMs?: number): Promise<SessionEvent>;
	cleanup(): Promise<void>;
}

let active: Harness | null = null;

function makeHarness(opts: {
	env?: Record<string, string>;
	fresh?: boolean;
	commands?: Record<string, WorkspaceCommandHandler>;
	record?: Partial<SessionRecord>;
} = {}): Harness {
	const stateDir = mkdtempSync(join(tmpdir(), "omp-ws-session-"));
	const canvas = new CanvasManager(stateDir);
	const record: SessionRecord = {
		id: "11111111-1111-4111-8111-111111111111",
		ompSessionId: "11111111-1111-4111-8111-111111111111",
		cwd: stateDir,
		createdAt: Date.now(),
		lastActivityAt: Date.now(),
		canvasToken: "tok_test_1234",
		...opts.record,
	};
	const events: SessionEvent[] = [];
	const waiters: { predicate: (event: SessionEvent) => boolean; resolve: (event: SessionEvent) => void }[] = [];
	const session = new WorkspaceSession(record, opts.fresh ?? true, {
		ompPath: FAKE_OMP,
		store: new OmpSessionStore(join(stateDir, "sessions"), FAKE_OMP, opts.env),
		canvas,
		resolveWorkspaceCommand: name => opts.commands?.[name],
		notifyChanged: () => {},
		...(opts.env ? { env: opts.env } : {}),
		log: () => {},
	});
	session.subscribe(event => {
		events.push(event);
		for (let i = waiters.length - 1; i >= 0; i--) {
			const waiter = waiters[i]!;
			if (waiter.predicate(event)) {
				waiters.splice(i, 1);
				waiter.resolve(event);
			}
		}
	});
	const harness: Harness = {
		session,
		events,
		stateDir,
		waitForEvent(predicate, timeoutMs = 5000) {
			const existing = events.find(predicate);
			if (existing) return Promise.resolve(existing);
			const { promise, resolve, reject } = Promise.withResolvers<SessionEvent>();
			waiters.push({ predicate, resolve });
			setTimeout(() => reject(new Error("timed out waiting for session event")), timeoutMs);
			return promise;
		},
		async cleanup() {
			await session.close();
			canvas.dispose();
			rmSync(stateDir, { recursive: true, force: true });
		},
	};
	active = harness;
	return harness;
}

afterEach(async () => {
	if (active) await active.cleanup();
	active = null;
});

function isFakeReceived(event: SessionEvent, message: string): boolean {
	return (
		event.kind === "omp" &&
		event.frame.type === "fake_received" &&
		isRecord(event.frame.command) &&
		event.frame.command.message === message
	);
}

function editGuard(summary: SessionSummary) {
	return { sourceSessionId: summary.ompSessionId, sourceHistoryToken: summary.historyToken };
}

async function openEdit(h: Harness, row: DisplayMessage): Promise<MessageEditSource> {
	if (!row.editKey) throw new Error(`Missing edit affordance at index ${row.index}`);
	return await h.session.command({ type: "edit_message", index: row.index, editKey: row.editKey, ...editGuard(h.session.summary()) }) as MessageEditSource;
}

describe("WorkspaceSession", () => {
	test("spawns lazily, runs the startup sequence and loads history", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "5" } });
		expect(h.session.summary().status).toBe("dormant");
		const snapshot = await h.session.snapshot();
		expect(snapshot.summary.status).toBe("idle");
		expect(snapshot.messages).toHaveLength(5);
		expect(snapshot.messages.map(m => m.index)).toEqual([0, 1, 2, 3, 4]);
		expect(snapshot.state).not.toBeNull();
		expect(snapshot.state).not.toContainKey("systemPrompt");
		expect(snapshot.state).not.toContainKey("dumpTools");
		expect(snapshot.commands.length).toBeGreaterThan(0);
		// Title falls back to the first user message of the history.
		expect(snapshot.summary.title).toBe("history user 0");
	});

	test("a startup hook can be answered before the first snapshot resolves", async () => {
		const h = makeHarness({ env: { FAKE_STARTUP_DIALOG: "1" } });
		const ready = h.session.snapshot();
		await h.waitForEvent(event => event.kind === "ui_pending" && event.pendingUi.some(r => r.id === "startup"));
		await h.session.command({ type: "ui_response", response: { id: "startup", confirmed: true } });
		expect((await ready).summary.status).toBe("idle");
	});

	test("falls back to get_messages when paging fails", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "3", FAKE_PAGE_FAIL: "busy" } });
		const snapshot = await h.session.snapshot();
		expect(snapshot.messages).toHaveLength(3);
	});

	test("a stale later page discards the collected prefix before installing the fresh live context", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "300", FAKE_PAGE_FAIL: "stale" } });
		const snapshot = await h.session.snapshot();
		expect(snapshot.messages.map(m => [m.index, m.message.content])).toEqual([[0, "Fresh snapshot"]]);
	});

	test("a reload too large for a single native frame still installs all its pages", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "400", FAKE_MAX_FRAME: "8192", FAKE_MAX_REASSEMBLED: "36000" } });
		await h.session.snapshot();
		await h.session.command({ type: "reload_history" });
		const early = await h.session.command({ type: "older_messages", before: 200, limit: 200 }) as { messages: DisplayMessage[] };
		const rows = [...early.messages, ...h.session.currentSnapshot().messages];
		expect(rows.map(r => r.message.timestamp)).toEqual(Array.from({ length: 400 }, (_, i) => 1000 + i));
	});

	test("prompt resolves on admission and message_end events carry indices", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_DELAY_MS: "0" } });
		await h.session.snapshot();
		await h.session.command({ type: "prompt", text: "SAY hello there" });
		const assistant = await h.waitForEvent(
			e => e.kind === "message" && e.message.message.role === "assistant" && JSON.stringify(e.message).includes("hello there"),
		);
		if (assistant.kind !== "message") throw new Error("unreachable");
		expect(assistant.message.index).toBe(3); // 2 history + user + assistant
		const user = h.events.find(e => e.kind === "message" && e.message.message.role === "user");
		if (!user || user.kind !== "message") throw new Error("missing user message event");
		expect(user.message.index).toBe(2);
		const snapshot = await h.session.snapshot();
		expect(snapshot.streaming).toBeNull();
		expect(snapshot.messages).toHaveLength(4);
	});

	test("subscriber joining mid-stream sees the partial assistant message", async () => {
		const h = makeHarness({ env: { FAKE_DELAY_MS: "40" } });
		await h.session.snapshot();
		const full = "abcdefghijklmnopqrstuvwxyz0123456789";
		await h.session.command({ type: "prompt", text: `SAY ${full}` });
		await h.waitForEvent(
			e => e.kind === "omp" && e.frame.type === "message_update" && JSON.stringify(e.frame).includes("text_delta"),
		);
		const snapshot = await h.session.snapshot();
		expect(snapshot.streaming).not.toBeNull();
		const content = snapshot.streaming?.message.content ?? [];
		const first: unknown = content[0];
		if (!isRecord(first) || typeof first.text !== "string") throw new Error("no partial text block");
		expect(first.text.length).toBeGreaterThan(0);
		expect(first.text.length).toBeLessThan(full.length);
		expect(full.startsWith(first.text)).toBe(true);
		await h.waitForEvent(e => e.kind === "message" && JSON.stringify(e.message).includes(full));
	});

	test("/clear clears existing history in place without admitting a model turn", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "3" } });
		const before = await h.session.snapshot();
		expect(await h.session.command({ type: "prompt", text: "/clear" })).toMatchObject({ droppedCount: 3 });
		const after = await h.session.snapshot();
		expect(after.messages).toEqual([]);
		expect(after.summary.ompSessionId).toBe(before.summary.ompSessionId);
		expect(after.summary.historyToken).not.toBe(before.summary.historyToken);
		await expect(h.session.command({ type: "prompt", expectedSessionId: before.summary.ompSessionId, expectedHistoryToken: before.summary.historyToken, text: "stale" })).rejects.toMatchObject({ code: "stale_session" });
		expect(h.events.some(e => e.kind === "history")).toBe(true);
	});

	test.each(["dormant", "ready"])("retired wire commands cannot change a %s session", async phase => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2" } });
		const snapshot = phase === "ready" ? await h.session.snapshot() : h.session.currentSnapshot();
		for (const type of ["rewind_targets", "rewind"]) {
			const obsolete = { type, sourceSessionId: snapshot.summary.ompSessionId, entryId: "e1" };
			await expect(h.session.command(obsolete as unknown as ClientCommand)).rejects.toMatchObject({ code: "unknown_command" });
		}
		expect(h.session.currentSnapshot()).toEqual(snapshot);
	});

	test("lost navigation acknowledgement reloads the actual durable path in the same file, without resending", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_TREE_DISCONNECT: "1", FAKE_PERSIST_TREE: "1", FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const { entryId } = await openEdit(h, before.messages[0]!);
		const send = { type: "resend_message", entryId, text: "lost", ...editGuard(before.summary) } as const;
		await expect(h.session.command(send)).rejects.toMatchObject({ code: "rewind_unknown" });
		expect(h.session.summary().historyRecovery).toBe("reload");
		expect(h.session.currentSnapshot().messages).toEqual([]);
		await h.session.command({ type: "reload_history" });
		const after = h.session.currentSnapshot();
		expect(after.summary.ompSessionId).toBe(before.summary.ompSessionId);
		expect(after.state?.sessionFile).toBe(before.state?.sessionFile);
		expect(after.summary.historyToken).not.toBe(before.summary.historyToken);
		expect(after.summary.historyRecovery).toBeUndefined();
		// A native move without any following append need not survive a hard exit.
		expect(after.messages.map(m => m.message)).toEqual(before.messages.map(m => m.message));
		await expect(h.session.command(send)).rejects.toMatchObject({ code: "stale_rewind" });
		expect(h.events.some(e => isFakeReceived(e, "lost"))).toBe(false);
	});

	test.each(["FAKE_EXTERNAL_SWITCH", "FAKE_EXTERNAL_FILE"])("native identity is checked before both workspace slash handlers and prompt admission (%s)", async change => {
		let linked = false;
		const h = makeHarness({ env: { [change]: "1", FAKE_ECHO_COMMANDS: "1" }, commands: { link: async () => { linked = true; return "linked"; } } });
		const { ompSessionId: expectedSessionId, historyToken: expectedHistoryToken } = (await h.session.snapshot()).summary;
		await expect(h.session.command({ type: "prompt", expectedSessionId, expectedHistoryToken, text: "/link" })).rejects.toMatchObject({ code: "stale_session" });
		await expect(h.session.command({ type: "prompt", expectedSessionId, expectedHistoryToken, text: "stale draft" })).rejects.toMatchObject({ code: "stale_session" });
		expect(linked).toBe(false);
		expect(h.events.some(e => isFakeReceived(e, "stale draft"))).toBe(false);
		await h.session.command({ type: "reload_history" });
		const current = h.session.summary();
		await h.session.command({ type: "prompt", expectedSessionId: current.ompSessionId, expectedHistoryToken: current.historyToken, text: "intended draft" });
		expect(h.events.some(e => isFakeReceived(e, "intended draft"))).toBe(true);
	});

	test("a freshly linked Feishu snapshot guards the first spawn and ordinary appends without a new token", async () => {
		const h = makeHarness();
		const { ompSessionId: expectedSessionId, historyToken: expectedHistoryToken } = h.session.currentSnapshot().summary;
		await h.session.command({ type: "prompt", expectedSessionId, expectedHistoryToken, text: "SAY first turn" }, { kind: "feishu", chatId: "room" });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
		expect(h.session.currentSnapshot().messages[1]?.message.content).toEqual([{ type: "text", text: "first turn" }]);
		expect(h.session.summary().historyToken).toBe(expectedHistoryToken);
	});

	test("an extension navigation excludes input through its hook and reload; rejection or an unchanged reload does not invalidate the guard", async () => {
		let linked = false;
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_ECHO_COMMANDS: "1" }, commands: { link: async () => { linked = true; return "linked"; } } });
		const before = await h.session.snapshot();
		const guard = { expectedSessionId: before.summary.ompSessionId, expectedHistoryToken: before.summary.historyToken };
		await expect(h.session.command({ type: "prompt", ...guard, text: "/local-tree reject" })).rejects.toMatchObject({ message: "Native command refused" });
		expect(h.session.summary().historyToken).toBe(guard.expectedHistoryToken);
		await h.session.command({ type: "prompt", ...guard, text: "/local-tree" });
		await h.waitForEvent(e => e.kind === "ui_pending" && e.pendingUi.some(r => r.id === "local-command"));
		const stale = { type: "prompt", ...guard, text: "old path" } as const;
		await expect(h.session.command(stale)).rejects.toMatchObject({ code: "session_busy" });
		await expect(h.session.command({ ...stale, text: "/link" })).rejects.toMatchObject({ code: "session_busy" });
		expect(linked).toBe(false);
		await h.session.command({ type: "ui_response", response: { id: "local-command", confirmed: true } });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "fake_history_waiting");
		await expect(h.session.command(stale)).rejects.toMatchObject({ code: "session_busy" });
		await h.session.command({ type: "abort" }); // release the read-only reconciliation
		await h.waitForEvent(e => e.kind === "reset");
		await expect(h.session.command(stale)).rejects.toMatchObject({ code: "stale_session" });
		const current = h.session.currentSnapshot();
		expect(current.messages).toEqual([]);
		expect(current.summary.ompSessionId).toBe(guard.expectedSessionId);
		expect(current.summary.historyToken).not.toBe(guard.expectedHistoryToken);
		expect(h.events.some(e => isFakeReceived(e, "old path"))).toBe(false);
		const rootGuard = { ...guard, expectedHistoryToken: current.summary.historyToken };
		await h.session.command({ type: "prompt", ...rootGuard, text: "/local-tree forward" });
		expect(h.session.currentSnapshot().messages.map(m => m.message)).toEqual(before.messages.map(m => m.message));
		await expect(h.session.command({ type: "prompt", ...rootGuard, text: "another old view" })).rejects.toMatchObject({ code: "stale_session" });
	});

	test("a pending edit lookup never reserves the session against input or abort", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_ENTRIES_GATE: "1", FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const lookup = openEdit(h, before.messages[0]!);
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "fake_entries_waiting");
		await h.session.command({ type: "prompt", text: "HOLD_TICKET" });
		await h.session.command({ type: "abort" });
		expect(await lookup).toMatchObject({ entryId: "e1", text: "history user 0" });
		expect(h.events.some(e => isFakeReceived(e, "HOLD_TICKET"))).toBe(true);
	});

	test("unadvertised CLI-only slash input cannot escape through RPC prompts or the follow-up queue", async () => {
		const h = makeHarness({ env: { FAKE_ECHO_COMMANDS: "1" } });
		for (const text of ["/rewind", "/branch", "/queue /rewind"]) {
			await expect(h.session.command({ type: "prompt", text })).rejects.toMatchObject({ code: "unsupported_command", message: expect.stringContaining("Use Edit") });
		}
		for (const text of ["/tree", "/new", "/resume", "/delete", "/fork", " /branch:/tmp/x", "/branch:custom-extra", "/branch:custom\narg"]) {
			await expect(h.session.command({ type: "prompt", text })).rejects.toMatchObject({ code: "unsupported_command" });
		}
		expect(h.events.some(e => e.kind === "omp" && e.frame.type === "fake_received")).toBe(false);
		for (const text of ["/models:fake", "/branch:custom arg", "/skill:review\ninput", "/tmp/sample.ts is failing"]) {
			await h.session.command({ type: "prompt", text });
			expect(h.events.some(e => isFakeReceived(e, text))).toBe(true);
		}
	});

	test("a registered extension may own /rewind and its /branch alias", async () => {
		const h = makeHarness({ env: { FAKE_ECHO_COMMANDS: "1", FAKE_REGISTERED_REWIND: "1" } });
		for (const text of ["/rewind extension-argument", "/branch extension-argument"]) {
			await h.session.command({ type: "prompt", text });
			expect(h.events.some(e => isFakeReceived(e, text))).toBe(true);
		}
	});

	test("prompt while running steers; /queue sends a follow-up", async () => {
		const h = makeHarness({ env: { FAKE_DELAY_MS: "40", FAKE_ECHO_COMMANDS: "1" } });
		await h.session.snapshot();
		await h.session.command({ type: "prompt", text: "SAY a slow streaming reply" });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "agent_start");
		await h.session.command({ type: "prompt", text: "steer me" });
		const steered = await h.waitForEvent(e => isFakeReceived(e, "steer me"));
		if (steered.kind !== "omp" || !isRecord(steered.frame.command)) throw new Error("unreachable");
		expect(steered.frame.command.streamingBehavior).toBe("steer");

		await h.session.command({ type: "prompt", text: "/queue later task" });
		const queued = await h.waitForEvent(e => isFakeReceived(e, "later task"));
		if (queued.kind !== "omp" || !isRecord(queued.frame.command)) throw new Error("unreachable");
		expect(queued.frame.command.streamingBehavior).toBe("followUp");
	});

	test("explicit followUp mode is honored while idle", async () => {
		const h = makeHarness({ env: { FAKE_DELAY_MS: "0", FAKE_ECHO_COMMANDS: "1" } });
		await h.session.snapshot();
		await h.session.command({ type: "prompt", text: "SAY queued", mode: "followUp" });
		const received = await h.waitForEvent(e => isFakeReceived(e, "SAY queued"));
		if (received.kind !== "omp" || !isRecord(received.frame.command)) throw new Error("unreachable");
		expect(received.frame.command.streamingBehavior).toBe("followUp");
	});

	test("pendingUi: first answer wins, second gets ui_already_answered", async () => {
		const h = makeHarness({ env: { FAKE_DELAY_MS: "0" } });
		await h.session.snapshot();
		await h.session.command({ type: "prompt", text: "UI confirm" });
		const pendingEvent = await h.waitForEvent(e => e.kind === "ui_pending" && e.pendingUi.length === 1);
		if (pendingEvent.kind !== "ui_pending") throw new Error("unreachable");
		const request = pendingEvent.pendingUi[0]!;
		expect(request.method).toBe("confirm");
		expect(h.session.summary().status).toBe("waiting");
		const { entryId } = await openEdit(h, h.session.currentSnapshot().messages[0]!);
		await expect(h.session.command({ type: "resend_message", ...editGuard(h.session.summary()), entryId, text: "late" })).rejects.toMatchObject({
			code: "session_busy",
			message: expect.stringContaining("a dialog is waiting for an answer"),
		});

		await h.session.command({ type: "ui_response", response: { id: request.id, confirmed: true } });
		await expect(h.session.command({ type: "ui_response", response: { id: request.id, confirmed: false } })).rejects.toMatchObject({
			code: "ui_already_answered",
		});
		await h.waitForEvent(e => e.kind === "message" && JSON.stringify(e.message).includes("ui answered: true"));
		expect(h.session.summary().pendingUi).toBe(0);
	});

	test("canvas_show host tool updates the session canvas", async () => {
		const h = makeHarness({ env: { FAKE_DELAY_MS: "0" } });
		await h.session.snapshot();
		await h.session.command({ type: "prompt", text: "HOST" });
		const canvasEvent = await h.waitForEvent(e => e.kind === "canvas");
		if (canvasEvent.kind !== "canvas") throw new Error("unreachable");
		expect(canvasEvent.canvas.version).toBe(1);
		expect(canvasEvent.canvas.url).toBe("/canvas/tok_test_1234/");
		expect(canvasEvent.canvas.title).toBe("Hi");
		const toolResult = await h.waitForEvent(e => e.kind === "message" && JSON.stringify(e.message).includes("Canvas updated (v1): Hi"));
		expect(toolResult.kind).toBe("message");
		const snapshot = await h.session.snapshot();
		expect(snapshot.canvas?.version).toBe(1);
	});

	test("workspace commands are intercepted without spawning omp", async () => {
		let seenArgs: string | undefined;
		const h = makeHarness({
			commands: {
				link: async (_session, args) => {
					seenArgs = args;
					return "Send /link ABC123 to the bot";
				},
			},
		});
		const result = await h.session.command({ type: "prompt", text: "/link now please" });
		expect(result).toEqual({ notice: "Send /link ABC123 to the bot" });
		expect(seenArgs).toBe("now please");
		expect(h.session.summary().status).toBe("dormant"); // no spawn for intercepted commands
		const notice = h.events.find(e => e.kind === "notice" && e.level === "info");
		expect(notice).toBeDefined();
	});

	test("rename updates the title", async () => {
		const h = makeHarness({ env: { FAKE_DELAY_MS: "0" } });
		await h.session.snapshot();
		await h.session.command({ type: "rename", name: "My Research" });
		expect(h.session.summary().title).toBe("My Research");
	});

	test("older_messages pages backwards over the transcript", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "8" } });
		await h.session.snapshot();
		const page = await h.session.command({ type: "older_messages", before: 6, limit: 4 });
		if (!isRecord(page) || !Array.isArray(page.messages)) throw new Error("bad older_messages result");
		expect(page.messages).toHaveLength(4);
		const first: unknown = page.messages[0];
		if (!isRecord(first)) throw new Error("bad message");
		expect(first.index).toBe(2);
		expect(page.hasMore).toBe(true);
		const rest = await h.session.command({ type: "older_messages", before: 2, limit: 10 });
		if (!isRecord(rest) || !Array.isArray(rest.messages)) throw new Error("bad older_messages result");
		expect(rest.messages).toHaveLength(2);
		expect(rest.hasMore).toBe(false);
	});

	test("tool_detail returns a call's full arguments and result without images", async () => {
		const output = "o".repeat(10_000);
		const history = [
			{ role: "user", content: "go", timestamp: 1 },
			{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "write", arguments: { path: "a", content: "w".repeat(9000) } }], timestamp: 2 },
			{ role: "toolResult", toolCallId: "c1", toolName: "write", content: [{ type: "text", text: output }, { type: "image", mimeType: "image/png", data: "AAAA" }], timestamp: 3 },
		];
		const h = makeHarness({ env: { FAKE_HISTORY_JSON: JSON.stringify(history) } });
		await h.session.snapshot();
		const detail = await h.session.command({ type: "tool_detail", toolCallId: "c1" });
		expect(detail).toMatchObject({ args: { path: "a", content: "w".repeat(9000) }, result: { toolCallId: "c1", content: [{ type: "text", text: output }] } });
		await expect(h.session.command({ type: "tool_detail", toolCallId: "gone" })).rejects.toMatchObject({ code: "not_found" });
	});

	test("multiple edits keep the source and earlier siblings in one file, and reject stale views of common ancestors", async () => {
		const user = { role: "user", content: "same", timestamp: 1 };
		const h = makeHarness({ env: { FAKE_HISTORY_JSON: JSON.stringify([user, { ...user, timestamp: 2 }]), FAKE_HISTORY_COUNT: "200", FAKE_ECHO_COMMANDS: "1", FAKE_PERSIST_TREE: "1" } });
		const before = await h.session.snapshot();
		const guard = editGuard(before.summary);
		const treePath = before.state!.sessionFile!;
		const original = await Bun.file(treePath).json();
		const { messages } = await h.session.command({ type: "older_messages", before: before.messages[0]!.index }) as { messages: DisplayMessage[] };
		expect(messages.map(m => m.index)).toEqual([0, 1]);
		await expect(h.session.command({ type: "edit_message", index: 1, editKey: messages[0]!.editKey!, ...guard })).rejects.toMatchObject({ code: "stale_rewind" });
		expect(await openEdit(h, messages[0]!)).toEqual({ entryId: "e1", text: "same", images: [] });
		const edit = await openEdit(h, messages[1]!);
		expect(edit).toEqual({ entryId: "e2", text: "same", images: [] });
		expect(h.session.currentSnapshot()).toEqual(before);
		expect(await Bun.file(treePath).json()).toEqual(original);
		const resend = { type: "resend_message" as const, ...guard, entryId: edit.entryId, text: "revised" };
		expect(await h.session.command(resend)).toEqual({ status: "sent" });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
		const after = h.session.currentSnapshot();
		expect(after.messages.map(m => m.message.role)).toEqual(["user", "user", "assistant"]);
		expect(after.messages[0]?.message).toEqual(user);
		expect(after.messages[1]?.message.content).toEqual([{ type: "text", text: "revised" }]);
		expect(after.summary.ompSessionId).toBe(guard.sourceSessionId);
		expect(after.state?.sessionFile).toBe(before.state!.sessionFile);
		expect(after.summary.historyToken).not.toBe(guard.sourceHistoryToken);
		expect(h.events.filter(e => isFakeReceived(e, "revised"))).toMatchObject([{ frame: { sessionId: after.summary.ompSessionId } }]);
		await expect(h.session.command(resend)).rejects.toMatchObject({ code: "stale_rewind" });
		const first = await Bun.file(treePath).json();
		expect(first.entries.slice(0, original.entries.length)).toEqual(original.entries);
		expect(first.entries.slice(-2)).toMatchObject([{ id: "e203", parentId: "e1" }, { id: "e204", parentId: "e203" }]);
		const root = await openEdit(h, after.messages[0]!); // still on both paths, now opened by a fresh view
		await expect(h.session.command({ ...resend, entryId: root.entryId })).rejects.toMatchObject({ code: "stale_rewind" });
		await expect(h.session.command({ type: "prompt", expectedSessionId: guard.sourceSessionId, expectedHistoryToken: guard.sourceHistoryToken, text: "old view" })).rejects.toMatchObject({ code: "stale_session" });
		expect(await h.session.command({ ...resend, ...editGuard(after.summary), entryId: root.entryId, text: "SAY new root" })).toEqual({ status: "sent" });
		await h.waitForEvent(e => e.kind === "message" && e.message.message.role === "assistant" && JSON.stringify(e.message).includes("new root"));
		const second = await Bun.file(treePath).json();
		expect(second.entries.slice(0, first.entries.length)).toEqual(first.entries);
		expect(second.entries.slice(-2)).toMatchObject([{ id: "e205", parentId: null }, { id: "e206", parentId: "e205" }]);
		expect(second.leafId).toBe("e206");
		expect(readdirSync(h.stateDir).filter(name => name.endsWith(".fake-tree.json"))).toEqual([`${guard.sourceSessionId}.fake-tree.json`]);
		await h.session.command({ type: "reload_history" });
		expect(h.session.currentSnapshot().messages.map(m => m.message.content)).toEqual([[{ type: "text", text: "SAY new root" }], [{ type: "text", text: "new root" }]]);
	});

	test.each([true, false])("live edits preserve server-owned image bytes (unchanged: %p)", async unchanged => {
		const h = makeHarness({ env: { FAKE_ECHO_COMMANDS: "1", FAKE_DELAY_MS: "0" } });
		const images = [{ type: "image" as const, mimeType: "image/png", data: "Zmlyc3Q=" }, { type: "image" as const, mimeType: "image/jpeg", data: "c2Vjb25k" }];
		const original = "  line 1\r\nline 2\r  ";
		await h.session.command({ type: "prompt", text: original, images });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
		const live = h.events.find(e => e.kind === "message" && e.message.message.role === "user");
		if (live?.kind !== "message") throw new Error("Missing live prompt");
		const guard = editGuard(h.session.summary());
		const edit = await openEdit(h, live.message);
		expect(edit).toEqual({ entryId: "e1", text: original, images });
		const text = unchanged ? edit.text : ""; // images alone are a valid revised turn
		const afterOriginal = h.events.length;
		expect(await h.session.command({ type: "resend_message", ...guard, entryId: edit.entryId, text })).toEqual({ status: "sent" });
		const sent = h.events.slice(afterOriginal).filter(e => isFakeReceived(e, text) && e.kind === "omp" && e.frame.sessionId === guard.sourceSessionId);
		expect(sent).toMatchObject([{ frame: { command: { message: text, images } } }]);
	});

	test("Send rereads attachments even when a native image cleanup kept the IDs, file and leaf", async () => {
		const image = { type: "image" as const, mimeType: "image/png", data: "YWJj" };
		const h = makeHarness({ env: { FAKE_DROP_IMAGES: "1", FAKE_ECHO_COMMANDS: "1", FAKE_HISTORY_JSON: JSON.stringify([
			{ role: "user", content: "first" }, { role: "user", content: [{ type: "text", text: "photo" }, image] },
		]) } });
		const before = await h.session.snapshot();
		const edit = await openEdit(h, before.messages[1]!);
		expect(edit.images).toEqual([image]);
		await expect(h.session.command({ type: "resend_message", ...editGuard(before.summary), entryId: edit.entryId, text: "revised" })).rejects.toMatchObject({ code: "stale_rewind" });
		expect(h.events.some(e => isFakeReceived(e, "revised"))).toBe(false);
	});

	test.each([2, 3])("losing the canonical cursor during read %i never admits an edit using cached entries", async read => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "4", FAKE_FORGET_CURSOR_AT: String(read), FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const edit = await openEdit(h, before.messages[2]!);
		const send = h.session.command({ type: "resend_message", ...editGuard(before.summary), entryId: edit.entryId, text: "wrong context" });
		if (read === 2) await expect(send).rejects.toMatchObject({ code: "stale_rewind" });
		else expect(await send).toMatchObject({ status: "not_sent" });
		expect(h.session.summary().historyToken).not.toBe(before.summary.historyToken);
		expect(h.events.some(e => isFakeReceived(e, "wrong context"))).toBe(false);
	});

	test("supported custom rows recover the invocation or collab draft, never expanded skill instructions", async () => {
		const base = { role: "custom", attribution: "user", customType: "skill-prompt", content: "expanded body", timestamp: 888 };
		const invocation = "/skill:review  mine\r\n";
		const h = makeHarness({ env: { FAKE_HISTORY_JSON: JSON.stringify([
			{ ...base, details: { prompt: invocation } }, { ...base, customType: "collab-prompt", content: [{ type: "text", text: "a\n" }, { type: "text", text: "b" }] },
			base, { ...base, attribution: "agent", details: { prompt: invocation } }, { role: "user", timestamp: 3, attribution: "agent", content: "not mine" },
			{ role: "user", synthetic: true, timestamp: 4, content: "not mine" }, { ...base, customType: "extension", content: "not mine" },
			{ role: "user", timestamp: 5, content: [{ type: "unknown", data: "unsupported attachment" }] },
		]), FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		expect(before.messages.slice(2).every(m => m.editKey === undefined)).toBe(true);
		expect(await openEdit(h, before.messages[1]!)).toEqual({ entryId: "e2", text: "a\nb", images: [] });
		const edit = await openEdit(h, before.messages[0]!);
		expect(edit.text).toBe(invocation);
		expect(await h.session.command({ type: "resend_message", ...editGuard(before.summary), entryId: edit.entryId, text: edit.text })).toEqual({ status: "sent" });
		expect(h.events.filter(e => isFakeReceived(e, invocation))).toHaveLength(1);
	});

	test("legacy rows without timestamps are editable only when their complete native content is unique", async () => {
		const row = { role: "user", content: [{ type: "text", text: "prefix".repeat(40) }] };
		const distinct = { role: "user", content: [...row.content, { type: "text", text: " tail" }] };
		const h = makeHarness({ env: { FAKE_HISTORY_JSON: JSON.stringify([row, distinct, row]) } });
		const { messages } = await h.session.snapshot();
		expect(await openEdit(h, messages[1]!)).toEqual({ entryId: "e2", text: "prefix".repeat(40) + " tail", images: [] });
		await expect(openEdit(h, messages[2]!)).rejects.toMatchObject({ code: "stale_rewind" });
	});

	test("indistinguishable native rows require an explicit durable ID, not an index or stream ID", async () => {
		const same = { role: "user", content: [{ type: "text", text: "identical" }], attribution: "user", timestamp: 1 };
		const h = makeHarness({ env: { FAKE_HISTORY_JSON: JSON.stringify([same, { ...same, entryId: "e1" }]), FAKE_LIVE_ENTRY_ID: "1", FAKE_PROMPT_TIMESTAMP: "1" } });
		const before = await h.session.snapshot();
		await expect(openEdit(h, before.messages[1]!)).rejects.toMatchObject({ code: "stale_rewind" });
		expect(h.session.currentSnapshot()).toEqual(before);
		await h.session.command({ type: "prompt", text: "identical" });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
		expect(await openEdit(h, h.session.currentSnapshot().messages[2]!)).toEqual({ entryId: "e3", text: "identical", images: [] });
	});

	test("invalid edit input never navigates or executes workspace commands; /clear makes an open entry stale", async () => {
		let linked = false;
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_ECHO_COMMANDS: "1" }, commands: { link: async () => { linked = true; return "linked"; } } });
		const before = await h.session.snapshot();
		const edit = await openEdit(h, before.messages[0]!);
		const send = { type: "resend_message" as const, ...editGuard(before.summary), entryId: edit.entryId };
		for (const text of ["/clear", "/queue later", "/link", "/model", "/skill:unavailable", "/rewind"]) {
			await expect(h.session.command({ ...send, text })).rejects.toMatchObject({ code: "unsupported_command" });
		}
		await expect(h.session.command({ ...send, text: "   " })).rejects.toMatchObject({ code: "invalid_message" });
		expect(linked).toBe(false);
		expect(h.session.currentSnapshot().messages).toEqual(before.messages);
		expect(h.session.record.ompSessionId).toBe(send.sourceSessionId);
		await h.session.command({ type: "prompt", text: "/clear" });
		expect(h.session.record.ompSessionId).toBe(send.sourceSessionId);
		await expect(h.session.command({ ...send, text: "stale" })).rejects.toMatchObject({ code: "stale_rewind" });
		expect(h.events.some(e => e.kind === "omp" && e.frame.type === "fake_received")).toBe(false);
	});

	test("an unrelated failed ticket cannot unlock Send, but read-only Edit can open before the admitted ticket settles", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2" } });
		const before = await h.session.snapshot();
		await h.session.command({ type: "prompt", text: "HOLD_TICKET" });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "prompt_result" && e.frame.status === "failed");
		const edit = await openEdit(h, before.messages[0]!);
		const send = { type: "resend_message" as const, ...editGuard(before.summary), entryId: edit.entryId, text: "late" };
		await expect(h.session.command(send)).rejects.toMatchObject({ code: "session_busy" });
		expect(h.session.currentSnapshot().messages).toEqual(before.messages);
		await h.session.command({ type: "abort" });
		expect(await h.session.command(send)).toEqual({ status: "sent" });
	});

	test("cancelling a before-tree hook preserves the current-leaf edit; an accepted move stays exclusive through prompt acknowledgement", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "3", FAKE_TREE_CONFIRM: "1", FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const { entryId } = await openEdit(h, before.messages[2]!);
		const send = { type: "resend_message" as const, ...editGuard(before.summary), entryId, text: "GATE_INPUT" };
		const cancelled = h.session.command(send);
		await h.waitForEvent(e => e.kind === "ui_pending" && e.pendingUi.some(r => r.id === "ui_1"));
		await expect(h.session.command(send)).rejects.toMatchObject({ code: "session_busy" });
		await expect(h.session.command({ type: "prompt", text: "interleave" })).rejects.toMatchObject({ code: "session_busy" });
		await h.session.command({ type: "ui_response", response: { id: "ui_1", confirmed: false } });
		expect(await cancelled).toEqual({ status: "cancelled" });
		expect(h.session.currentSnapshot().messages).toEqual(before.messages);
		expect(h.session.record.ompSessionId).toBe(send.sourceSessionId);
		expect(h.session.summary().historyToken).toBe(before.summary.historyToken);
		const accepted = h.session.command(send);
		await h.waitForEvent(e => e.kind === "ui_pending" && e.pendingUi.some(r => r.id === "ui_2"));
		await h.session.command({ type: "ui_response", response: { id: "ui_2", confirmed: true } });
		await h.waitForEvent(e => e.kind === "ui_pending" && e.pendingUi.some(r => r.id === "admission"));
		for (const cmd of [{ type: "prompt", text: "interleave" }, { type: "reload_history" }, { type: "abort" }, send] as const) {
			await expect(h.session.command(cmd)).rejects.toMatchObject({ code: "session_busy" });
		}
		await h.session.command({ type: "ui_response", response: { id: "admission", confirmed: true } });
		expect(await accepted).toEqual({ status: "sent" });
		expect(h.events.filter(e => isFakeReceived(e, "GATE_INPUT"))).toHaveLength(1);
	});

	test.each(["sibling", "reset", "shared"])("a moved native leaf (%s) invalidates an open row without any prior display or session-ID change", async leaf => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_MOVE_LEAF: leaf, FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const { entryId } = await openEdit(h, before.messages[0]!);
		await expect(h.session.command({ type: "resend_message", ...editGuard(before.summary), entryId, text: "wrong turn" })).rejects.toMatchObject({ code: "stale_rewind" });
		expect(h.session.summary().historyToken).not.toBe(before.summary.historyToken);
		expect(h.session.record.ompSessionId).toBe(before.summary.ompSessionId);
		expect(h.events.some(e => isFakeReceived(e, "wrong turn"))).toBe(false);
	});

	test("an oversized edited payload is refused before tree navigation", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_MAX_FRAME: "4096", FAKE_MAX_REASSEMBLED: "4096" } });
		const before = await h.session.snapshot();
		const { entryId } = await openEdit(h, before.messages[0]!);
		await expect(h.session.command({ type: "resend_message", entryId, text: "x".repeat(4096), ...editGuard(before.summary) })).rejects.toMatchObject({ code: "frame_too_large" });
		expect(h.session.record.ompSessionId).toBe(before.summary.ompSessionId);
		expect(h.session.currentSnapshot().messages).toEqual(before.messages);
	});

	test.each(["unchanged", "retained_suffix", "missing_prefix", "wrong_leaf", "new_notice", "old_notice"])("tree hooks cannot feed a wrong leaf or context into an edited prompt (%s)", async behavior => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "4", FAKE_TREE_CONTEXT: behavior, FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const { entryId } = await openEdit(h, before.messages[2]!);
		const result = await h.session.command({ type: "resend_message", ...editGuard(before.summary), entryId, text: "fresh turn" });
		expect(h.session.record.ompSessionId).toBe(before.summary.ompSessionId);
		if (behavior === "new_notice") expect(result).toEqual({ status: "sent" });
		else expect(result).toMatchObject({ status: "not_sent" });
		expect(h.events.filter(e => isFakeReceived(e, "fresh turn"))).toHaveLength(behavior === "new_notice" ? 1 : 0);
	});

	test.each(["live-failure", "compacted", "stale-summary", "missing-root"])("native context can filter failed ancestors, but never keep an abandoned summary or drop a retained user (%s)", async variant => {
		const seed = [{ role: "user", content: "retained root", timestamp: 1 }, { role: "assistant", stopReason: "error", content: [], timestamp: 2 },
			{ role: "user", content: "kept in compaction", timestamp: 3 }, { role: "assistant", content: "abandoned tail", timestamp: 4 }];
		const compacted = variant !== "live-failure";
		const h = makeHarness({ env: { FAKE_HISTORY_JSON: JSON.stringify(seed), FAKE_ECHO_COMMANDS: "1",
			...(compacted ? { FAKE_FIRST_KEPT: "e3" } : {}), ...(variant === "stale-summary" ? { FAKE_TREE_CONTEXT: "abandoned_summary" } : {}),
			...(variant === "missing-root" ? { FAKE_TREE_CONTEXT: "missing_prefix" } : {}) } });
		const before = await h.session.snapshot();
		if (compacted) expect(before.messages[0]?.message.role).toBe("compactionSummary");
		else expect(before.messages[1]?.message.stopReason).toBe("error");
		const edit = await openEdit(h, before.messages[compacted ? 1 : 2]!);
		const result = await h.session.command({ type: "resend_message", ...editGuard(before.summary), entryId: edit.entryId, text: "SAY revised" });
		if (variant === "stale-summary" || variant === "missing-root") {
			expect(result).toMatchObject({ status: "not_sent" });
			expect(h.events.some(e => isFakeReceived(e, "SAY revised"))).toBe(false);
		} else {
			expect(result).toEqual({ status: "sent" });
			await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
			expect(h.session.currentSnapshot().messages.map(m => m.message.content)).toEqual(["retained root", [{ type: "text", text: "SAY revised" }], [{ type: "text", text: "revised" }]]);
		}
	});

	test.each(["missing_prefix", "missing_reply", "earlier_summary", "missing_earlier_summary", "missing_kept_root"])("crossing a compaction keeps retained authored turns but not superseded ones (%s)", async variant => {
		const seed = [{ role: "custom", customType: "skill-prompt", attribution: "user", content: "expanded", details: { prompt: "/skill:review" }, timestamp: 1 },
			{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "completed" }], timestamp: 2 },
			{ role: "user", content: "edit me", timestamp: 3 }];
		const earlier = variant === "earlier_summary" || variant === "missing_earlier_summary" || variant === "missing_kept_root";
		const summarized = variant === "earlier_summary";
		const h = makeHarness({ env: { FAKE_HISTORY_JSON: JSON.stringify(seed), FAKE_FIRST_KEPT: earlier ? "e4" : "e3",
			...(earlier ? { FAKE_SUMMARIZE_ROOT: summarized ? "omit" : "keep" } : {}),
			...(!summarized ? { FAKE_TREE_CONTEXT: variant === "missing_earlier_summary" ? "missing_prefix" : variant } : {}), FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const edit = await openEdit(h, before.messages[1]!);
		const result = await h.session.command({ type: "resend_message", ...editGuard(before.summary), entryId: edit.entryId, text: "new request" });
		expect(result).toMatchObject({ status: summarized ? "sent" : "not_sent" });
		expect(h.events.some(e => isFakeReceived(e, "new request"))).toBe(summarized);
	});

	test.each(["intact", "late_read", "missing_reply", "missing_prefix"])("an edit after a live compaction is proven against the summarized context, not the rows still shown (%s)", async variant => {
		const seed = [{ role: "user", content: "first request", timestamp: 1 }, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "first answer" }], timestamp: 2 },
			{ role: "user", content: "second request", timestamp: 3 }, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "second answer" }], timestamp: 4 }];
		const sends = variant === "intact" || variant === "late_read";
		const h = makeHarness({ env: { FAKE_HISTORY_JSON: JSON.stringify(seed), FAKE_ECHO_COMMANDS: "1", ...(sends ? {} : { FAKE_TREE_CONTEXT: variant }) } });
		await h.session.snapshot();
		if (variant === "late_read") {
			// A history read issued before the compaction lands after it: its rows still predate the summary.
			await h.session.command({ type: "prompt", text: "DELAY_HISTORY_RELOAD" });
			await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "fake_history_waiting");
		}
		await h.session.command({ type: "compact" });
		if (variant === "late_read") await h.session.command({ type: "abort" }); // releases the pre-compaction page
		await h.session.command({ type: "prompt", text: "SAY next" });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
		const before = await h.session.snapshot();
		// The summary replaced the first turn in the live context only; the transcript still shows it.
		expect(before.messages.map(m => m.message.content)).toEqual(["first request", [{ type: "text", text: "first answer" }], "second request",
			[{ type: "text", text: "second answer" }], [{ type: "text", text: "SAY next" }], [{ type: "text", text: "next" }]]);
		const edit = await openEdit(h, before.messages[4]!);
		const settled = (e: SessionEvent) => e.kind === "omp" && e.frame.type === "session_settled";
		const turns = h.events.filter(settled).length;
		const result = await h.session.command({ type: "resend_message", ...editGuard(before.summary), entryId: edit.entryId, text: "SAY revised" });
		if (!sends) {
			// Dropping the summary or an authored turn after it is not a restore.
			expect(result).toMatchObject({ status: "not_sent" });
			expect(h.events.some(e => isFakeReceived(e, "SAY revised"))).toBe(false);
			return;
		}
		expect(result).toEqual({ status: "sent" });
		await h.waitForEvent(e => settled(e) && h.events.filter(settled).length > turns);
		expect(h.session.currentSnapshot().messages.map(m => m.message.content ?? m.message.summary)).toEqual(["compacted", "second request",
			[{ type: "text", text: "second answer" }], [{ type: "text", text: "SAY revised" }], [{ type: "text", text: "revised" }]]);
	});

	test.each([
		"intact", "tampered_toolResult", "tampered_user", "tampered_assistant", "wrong_digest", "missing_kept_root", "missing_reply", "sibling_delta",
	])("rewinding a long compacted branch requires a proven shake and intact retained turns (%s)", async variant => {
		const output = "build output\n".repeat(100);
		const toolCallId = "build";
		const tool = { role: "toolResult", toolCallId, toolName: "bash", isError: false, timestamp: 5, content: [{ type: "text", text: output }] };
		const seed = [
			{ role: "user", content: "summarized", timestamp: 1 },
			{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "earlier" }], timestamp: 2 },
			{ role: "user", content: "build it", timestamp: 3 },
			{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "make" } }], timestamp: 4 },
			tool,
			{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "build complete" }], timestamp: 6 },
		];
		const replacement = "[shaken build output]";
		const digest = Bun.hash.wyhash(variant === "wrong_digest" ? "other output" : output, 0n).toString(16);
		const shake = { at: 2000, ops: [{ kind: "toolResult", entryId: "e5", toolCallId, digest, replacement, replacementTokens: 10, level: "elide" }] };
		const h = makeHarness({ env: {
			FAKE_HISTORY_JSON: JSON.stringify(seed), FAKE_HISTORY_COUNT: "260", FAKE_FIRST_KEPT: "e3", FAKE_SHAKE: JSON.stringify(shake),
			FAKE_TREE_CONTEXT: variant, FAKE_ECHO_COMMANDS: "1", FAKE_PERSIST_TREE: "1",
		} });
		const before = await h.session.snapshot();
		const history = async () => {
			const end = h.session.currentSnapshot().messages.at(-1)!.index + 1;
			const page = await h.session.command({ type: "older_messages", before: end, limit: end }) as { messages: DisplayMessage[] };
			return page.messages.map(r => r.message);
		};
		const shown = await history();
		expect(shown.slice(0, 5)).toEqual([{ role: "compactionSummary", summary: "Earlier conversation" }, ...seed.slice(2)]);
		expect(shown.at(-3)?.stopReason).toBe("aborted");
		const treePath = before.state!.sessionFile!;
		const original = await Bun.file(treePath).json();
		const edit = await openEdit(h, before.messages.at(-2)!);
		expect(edit).toEqual({ entryId: original.entries.at(-2).id, text: "edit me", images: [] });
		const text = "SAY revised request";
		const send = { type: "resend_message" as const, ...editGuard(before.summary), entryId: edit.entryId, text };
		const result = await h.session.command(send);
		const sent = variant === "intact";
		expect(result).toMatchObject({ status: sent ? "sent" : "not_sent" });
		if (sent) {
			await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
			await expect(h.session.command(send)).rejects.toMatchObject({ code: "stale_rewind" });
		}
		const received = h.events.flatMap(e => e.kind === "omp" && e.frame.type === "fake_received" ? [e.frame.command] : []);
		const navigation = expect.objectContaining({ type: "navigate_tree", entryId: edit.entryId, summarize: false });
		expect(received).toEqual(sent ? [navigation, expect.objectContaining({ type: "prompt", message: text })] : [navigation]);
		if (!sent) return;
		const restored = await history();
		expect(restored.slice(0, -2)).toEqual([
			...shown.slice(0, 3), { ...tool, content: [{ type: "text", text: replacement }], prunedAt: shake.at }, ...shown.slice(4, -3),
		]);
		expect(restored.slice(-2)).toMatchObject([
			{ role: "user", content: [{ type: "text", text }] }, { role: "assistant", content: [{ type: "text", text: "revised request" }] },
		]);
		const branched = await Bun.file(treePath).json();
		expect(branched.entries.slice(0, original.entries.length)).toEqual(original.entries);
		expect(branched.entries.slice(original.entries.length)).toMatchObject([
			{ parentId: original.entries.at(-2).parentId, message: restored.at(-2) },
			{ parentId: branched.entries.at(-2).id, id: branched.leafId, message: restored.at(-1) },
		]);
	});

	test("a hook cannot re-inject a reply that only the screen still shows after a compaction", async () => {
		const failed = { role: "assistant", stopReason: "error", content: [], timestamp: 4 };
		const seed = [{ role: "user", content: "first request", timestamp: 1 }, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "first answer" }], timestamp: 2 },
			{ role: "user", content: "edit me", timestamp: 3 }, failed];
		const h = makeHarness({ env: { FAKE_HISTORY_JSON: JSON.stringify(seed), FAKE_ECHO_COMMANDS: "1", FAKE_TREE_CONTEXT: "reinject", FAKE_REINJECT: JSON.stringify(failed) } });
		await h.session.snapshot();
		await h.session.command({ type: "compact" }); // the rebuilt live context filters the failed reply
		const before = await h.session.snapshot();
		expect(before.messages.at(-1)?.message.stopReason).toBe("error");
		const edit = await openEdit(h, before.messages[2]!);
		expect(await h.session.command({ type: "resend_message", ...editGuard(before.summary), entryId: edit.entryId, text: "SAY revised" })).toMatchObject({ status: "not_sent" });
		expect(h.events.some(e => isFakeReceived(e, "SAY revised"))).toBe(false);
	});

	test.each(["get_entries", "get_state", "get_messages", "prompt"])("explicit post-move %s failure is unsent and cannot reuse the old edit", async failure => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "4", FAKE_AFTER_TREE_FAIL: failure, FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const { entryId } = await openEdit(h, before.messages[2]!);
		const send = { type: "resend_message" as const, ...editGuard(before.summary), entryId, text: "rejected" };
		expect(await h.session.command(send)).toMatchObject({ status: "not_sent", reason: expect.stringContaining("Injected read failure") });
		await expect(h.session.command(send)).rejects.toBeInstanceOf(WorkspaceError);
		expect(h.events.some(e => isFakeReceived(e, send.text))).toBe(false);
		expect(h.session.summary().historyRecovery).toBe(failure === "prompt" ? undefined : "reload");
		if (failure !== "prompt") {
			expect(h.session.currentSnapshot().messages).toEqual([]);
			await expect(h.session.command({ type: "prompt", expectedSessionId: send.sourceSessionId, expectedHistoryToken: send.sourceHistoryToken, text: "old tab draft" })).rejects.toMatchObject({ code: "stale_session" });
			const pendingToken = h.session.summary().historyToken;
			await h.session.command({ type: "reload_history" });
			const recovered = h.session.currentSnapshot();
			expect(recovered.messages.map(m => m.message)).toEqual(before.messages.slice(0, 2).map(m => m.message));
			expect(recovered.summary.ompSessionId).toBe(send.sourceSessionId);
			expect(recovered.summary.historyToken).not.toBe(send.sourceHistoryToken);
			expect(recovered.summary.historyToken).not.toBe(pendingToken);
			expect(recovered.summary.historyRecovery).toBeUndefined();
			expect(recovered.summary.error).toBeUndefined();
			expect(h.events.some(e => e.kind === "history")).toBe(true);
		}
	});

	test("a prompt recorded just before process exit has an unknown admission outcome, not permission to retry", async () => {
		const h = makeHarness({ env: { FAKE_PERSIST_TREE: "1" } });
		const { summary } = await h.session.snapshot();
		await expect(h.session.command({ type: "prompt", expectedSessionId: summary.ompSessionId, expectedHistoryToken: summary.historyToken,
			text: "LOSE_ADMISSION" })).rejects.toMatchObject({ code: "prompt_unknown" });
		await h.session.command({ type: "reload_history" });
		expect(h.session.currentSnapshot().messages.map(row => row.message.content)).toEqual(["LOSE_ADMISSION"]);
	});

	test.each(["navigate_tree", "prompt"])("ambiguous %s acknowledgement never enables a duplicate retry", async phase => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_PERSIST_TREE: "1", ...(phase === "navigate_tree" ? { FAKE_AFTER_TREE_FAIL: phase } : {}) } });
		const before = await h.session.snapshot();
		const { entryId } = await openEdit(h, before.messages[0]!);
		const send = { type: "resend_message" as const, ...editGuard(before.summary), entryId, text: "LOSE_ADMISSION" };
		await expect(h.session.command(send)).rejects.toMatchObject({ code: "rewind_unknown" });
		await expect(h.session.command(send)).rejects.toBeInstanceOf(WorkspaceError);
		await h.session.command({ type: "reload_history" });
		const current = h.session.currentSnapshot();
		expect(current.summary.ompSessionId).toBe(before.summary.ompSessionId);
		expect(current.summary.historyToken).not.toBe(before.summary.historyToken);
		expect(current.messages.map(m => m.message.content)).toEqual(phase === "prompt" ? ["LOSE_ADMISSION"] : []);
	});

	test("an explicitly refused native navigation leaves the original context usable", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "1", FAKE_TREE_BUSY: "1" } });
		const before = await h.session.snapshot();
		const edit = await openEdit(h, before.messages[0]!);
		await expect(h.session.command({ type: "resend_message", ...editGuard(before.summary), entryId: edit.entryId, text: "no" })).rejects.toMatchObject({ code: "session_busy" });
		expect(h.session.currentSnapshot()).toEqual(before);
	});

	test("a successful but no-op current-leaf custom navigation cannot append the edit to the original", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_JSON: JSON.stringify([{ role: "custom", attribution: "user", customType: "collab-prompt", content: "original", timestamp: 42 }]), FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const edit = await openEdit(h, before.messages[0]!);
		expect(await h.session.command({ type: "resend_message", ...editGuard(before.summary), entryId: edit.entryId, text: "must not append" })).toMatchObject({ status: "not_sent" });
		expect(h.events.some(e => isFakeReceived(e, "must not append"))).toBe(false);
	});

	test("a stale history response from the same process cannot restore an abandoned leaf", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2" } });
		const before = await h.session.snapshot();
		const edit = await openEdit(h, before.messages[0]!);
		await h.session.command({ type: "prompt", text: "DELAY_HISTORY_RELOAD" });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "fake_history_waiting");
		expect(await h.session.command({ type: "resend_message", ...editGuard(before.summary), entryId: edit.entryId, text: "SAY new leaf" })).toEqual({ status: "sent" });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
		const revised = h.session.currentSnapshot();
		await h.session.command({ type: "abort" }); // releases the captured, pre-navigation page
		expect(h.session.currentSnapshot().messages).toEqual(revised.messages);
		expect(revised.messages[1]?.message.content).toEqual([{ type: "text", text: "new leaf" }]);
	});

	test("crash turns the session exited; next snapshot respawns it", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_DELAY_MS: "0" } });
		await h.session.snapshot();
		await expect(h.session.command({ type: "prompt", text: "CRASH" })).rejects.toBeInstanceOf(WorkspaceError);
		await h.waitForEvent(e => e.kind === "reset");
		expect(h.session.summary().status).toBe("exited");
		const crashNotice = h.events.find(e => e.kind === "notice" && e.level === "error");
		expect(crashNotice).toBeDefined();

		const snapshot = await h.session.snapshot(); // respawn with --session-id <ompSessionId>
		expect(snapshot.summary.status).toBe("idle");
		expect(snapshot.messages).toHaveLength(2);
		expect(snapshot.summary.ompSessionId).toBe(h.session.record.ompSessionId);
	});

	test("restart stops the old omp child cleanly, reloads persisted history, and respawns in place without an error notice", async () => {
		const spawnLog = join(tmpdir(), `omp-ws-restart-${crypto.randomUUID()}.log`);
		try {
			const h = makeHarness({ env: { FAKE_PERSIST_TREE: "1", FAKE_DELAY_MS: "0", FAKE_SPAWN_LOG: spawnLog } });
			const before = await h.session.snapshot();
			await h.session.command({ type: "prompt", text: "SAY unique persisted reply" });
			await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
			expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(1);

			const preRestart = h.session.currentSnapshot();
			const res = await h.session.command({ type: "restart" });
			expect(res).toEqual({ sessionId: preRestart.summary.ompSessionId });

			const pids = readFileSync(spawnLog, "utf8").trim().split("\n");
			expect(pids).toHaveLength(2);
			expect(pids[1]).not.toBe(pids[0]);

			const after = h.session.currentSnapshot();
			expect(after.summary.status).toBe("idle");
			expect(after.summary.ompSessionId).toBe(before.summary.ompSessionId);
			expect(after.summary.historyToken).not.toBe(preRestart.summary.historyToken);
			expect(after.summary.historyRecovery).toBeUndefined();
			expect(after.messages.map(m => m.message.content)).toEqual([
				[{ type: "text", text: "SAY unique persisted reply" }],
				[{ type: "text", text: "unique persisted reply" }],
			]);
			expect(h.events.some(e => e.kind === "reset")).toBe(true);
			expect(h.events.some(e => e.kind === "notice" && e.level === "info" && e.message === "Session restarted.")).toBe(true);
			expect(h.events.some(e => e.kind === "notice" && e.level === "error")).toBe(false);
		} finally {
			rmSync(spawnLog, { force: true });
		}
	});

	test("bare /restart prompt restarts the session and cannot be resent as an edited message", async () => {
		const spawnLog = join(tmpdir(), `omp-ws-restart-prompt-${crypto.randomUUID()}.log`);
		try {
			const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "1", FAKE_DELAY_MS: "0", FAKE_SPAWN_LOG: spawnLog } });
			const before = await h.session.snapshot();
			const edit = await openEdit(h, before.messages[0]!);
			await expect(
				h.session.command({ type: "resend_message", ...editGuard(before.summary), entryId: edit.entryId, text: "/restart" }),
			).rejects.toMatchObject({ code: "unsupported_command" });

			await h.session.command({ type: "prompt", text: "/restart" });
			expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(2);
			expect(h.session.summary().status).toBe("idle");
		} finally {
			rmSync(spawnLog, { force: true });
		}
	});

	test("restart rejects while the session is busy and keeps the running child intact", async () => {
		const spawnLog = join(tmpdir(), `omp-ws-restart-busy-${crypto.randomUUID()}.log`);
		try {
			const h = makeHarness({ env: { FAKE_DELAY_MS: "0", FAKE_SPAWN_LOG: spawnLog } });
			await h.session.snapshot();
			await h.session.command({ type: "prompt", text: "UI confirm" });
			const uiEvent = await h.waitForEvent(e => e.kind === "ui_pending" && e.pendingUi.length > 0);
			const uiId = uiEvent.kind === "ui_pending" ? uiEvent.pendingUi[0]!.id : "";

			await expect(h.session.command({ type: "restart" })).rejects.toMatchObject({ code: "session_busy" });
			expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(1);
			expect(h.session.summary().status).toBe("waiting");

			await h.session.command({ type: "ui_response", response: { id: uiId, confirmed: true } });
			await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
			expect(h.session.summary().status).toBe("idle");
		} finally {
			rmSync(spawnLog, { force: true });
		}
	});

	test("restart recovers an exited session with a single respawn", async () => {
		const spawnLog = join(tmpdir(), `omp-ws-restart-exited-${crypto.randomUUID()}.log`);
		try {
			const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "1", FAKE_DELAY_MS: "0", FAKE_SPAWN_LOG: spawnLog } });
			await h.session.snapshot();
			await expect(h.session.command({ type: "prompt", text: "CRASH" })).rejects.toBeInstanceOf(WorkspaceError);
			await h.waitForEvent(e => e.kind === "reset");
			expect(h.session.summary().status).toBe("exited");

			await h.session.command({ type: "restart" });
			expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(2);
			expect(h.session.summary().status).toBe("idle");
			expect(h.session.summary().historyRecovery).toBeUndefined();
		} finally {
			rmSync(spawnLog, { force: true });
		}
	});

	test("concurrent snapshot during restart shares the respawn and close during drain spawns nothing", async () => {
		const spawnLog1 = join(tmpdir(), `omp-ws-restart-share-${crypto.randomUUID()}.log`);
		const spawnLog2 = join(tmpdir(), `omp-ws-restart-close-${crypto.randomUUID()}.log`);
		try {
			const h1 = makeHarness({ env: { FAKE_HISTORY_COUNT: "1", FAKE_DELAY_MS: "0", FAKE_EXIT_DELAY_MS: "120", FAKE_SPAWN_LOG: spawnLog1 } });
			await h1.session.snapshot();
			const restarting = h1.session.command({ type: "restart" });
			await h1.waitForEvent(e => e.kind === "reset");
			const [res, snap] = await Promise.all([restarting, h1.session.snapshot()]);
			expect(res).toEqual({ sessionId: h1.session.record.ompSessionId });
			expect(snap.summary.status).toBe("idle");
			expect(readFileSync(spawnLog1, "utf8").trim().split("\n")).toHaveLength(2);
			await h1.cleanup();
			active = null;

			const h2 = makeHarness({ env: { FAKE_DELAY_MS: "0", FAKE_EXIT_DELAY_MS: "120", FAKE_SPAWN_LOG: spawnLog2 } });
			await h2.session.snapshot();
			const closingRestart = h2.session.command({ type: "restart" });
			await h2.waitForEvent(e => e.kind === "reset");
			await h2.session.close();
			await expect(closingRestart).rejects.toMatchObject({ code: "session_closed" });
			expect(readFileSync(spawnLog2, "utf8").trim().split("\n")).toHaveLength(1);
		} finally {
			rmSync(spawnLog1, { force: true });
			rmSync(spawnLog2, { force: true });
		}
	});

	test("restart surfaces EOF persistence failure and does not claim success", async () => {
		const spawnLog = join(tmpdir(), `omp-ws-restart-eof-fail-${crypto.randomUUID()}.log`);
		try {
			const h = makeHarness({ env: { FAKE_DELAY_MS: "0", FAKE_SPAWN_LOG: spawnLog, FAKE_EOF_FAIL: "disk full while saving" } });
			await h.session.snapshot();
			await expect(h.session.command({ type: "restart" })).rejects.toMatchObject({
				code: "restart_failed",
				message: expect.stringContaining("disk full while saving"),
			});
			expect(h.session.summary().status).toBe("error");
			expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(1);
			expect(h.events.some(e => e.kind === "notice" && e.level === "info" && e.message === "Session restarted.")).toBe(false);
			expect(h.events.some(e => e.kind === "notice" && e.level === "error" && e.message.includes("disk full while saving"))).toBe(true);
		} finally {
			rmSync(spawnLog, { force: true });
		}
	});

	test("restart fails when the replacement child crashes during startup history load", async () => {
		const spawnLog = join(tmpdir(), `omp-ws-restart-load-crash-${crypto.randomUUID()}.log`);
		try {
			const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_DELAY_MS: "0", FAKE_SPAWN_LOG: spawnLog, FAKE_PAGE_FAIL: "crash_second" } });
			await h.session.snapshot();
			await expect(h.session.command({ type: "restart" })).rejects.toMatchObject({ code: "spawn_failed" });
			expect(h.session.summary().status).toBe("error");
			expect(h.events.some(e => e.kind === "notice" && e.level === "info" && e.message === "Session restarted.")).toBe(false);
		} finally {
			rmSync(spawnLog, { force: true });
		}
	});

	test("partial startup failure clears stale runtime flags so a subsequent restart succeeds", async () => {
		const spawnLog = join(tmpdir(), `omp-ws-restart-partial-${crypto.randomUUID()}.log`);
		try {
			const h = makeHarness({ env: { FAKE_DELAY_MS: "0", FAKE_SPAWN_LOG: spawnLog, FAKE_PARTIAL_STARTUP_FAIL: "1" } });
			await expect(h.session.snapshot()).rejects.toMatchObject({ code: "spawn_failed" });
			expect(h.session.summary().status).toBe("error");

			await h.session.command({ type: "restart" });
			expect(h.session.summary().status).toBe("idle");
			expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(2);
		} finally {
			rmSync(spawnLog, { force: true });
		}
	});

	test("preflight crash during restart does not double-spawn when a listener requests snapshot on reset", async () => {
		const spawnLog = join(tmpdir(), `omp-ws-restart-preflight-${crypto.randomUUID()}.log`);
		try {
			const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "1", FAKE_DELAY_MS: "0", FAKE_SPAWN_LOG: spawnLog, FAKE_CRASH_ON_STATE_READ: "2" } });
			await h.session.snapshot();
			let listenerSnap: Promise<unknown> | undefined;
			h.session.subscribe(event => {
				if (event.kind === "reset" && !listenerSnap) listenerSnap = h.session.snapshot();
			});
			const res = await h.session.command({ type: "restart" });
			expect(res).toEqual({ sessionId: h.session.record.ompSessionId });
			expect(listenerSnap).toBeDefined();
			await listenerSnap;
			expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(2);
			expect(h.session.summary().status).toBe("idle");
		} finally {
			rmSync(spawnLog, { force: true });
		}
	});

	test("guarded /restart prompt rejects stale native session identity and spawns once when dormant", async () => {
		const spawnLog = join(tmpdir(), `omp-ws-restart-guard-${crypto.randomUUID()}.log`);
		try {
			const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "1", FAKE_DELAY_MS: "0", FAKE_EXTERNAL_SWITCH: "1" } });
			const before = await h.session.snapshot();
			await expect(
				h.session.command(
					{ type: "prompt", text: "/restart", expectedSessionId: before.summary.ompSessionId, expectedHistoryToken: before.summary.historyToken },
					{ kind: "web" },
				),
			).rejects.toMatchObject({ code: "stale_session" });
			await h.cleanup();
			active = null;

			const h2 = makeHarness({ record: { identityUnconfirmed: true } });
			await expect(h2.session.command({ type: "restart" })).rejects.toMatchObject({
				code: "stale_session",
				message: expect.stringContaining("Resume the saved branch separately"),
			});
			await h2.cleanup();
			active = null;

			const h3 = makeHarness({ env: { FAKE_DELAY_MS: "0", FAKE_SPAWN_LOG: spawnLog } });
			const dormant = h3.session.summary();
			await h3.session.command(
				{ type: "prompt", text: "/restart", expectedSessionId: dormant.ompSessionId, expectedHistoryToken: dormant.historyToken },
				{ kind: "web" },
			);
			expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(1);
		} finally {
			rmSync(spawnLog, { force: true });
		}
	});

	test("restart rejects native-only busy state and warns without failing on recovered EOF error", async () => {
		const spawnLog = join(tmpdir(), `omp-ws-restart-native-${crypto.randomUUID()}.log`);
		try {
			const h = makeHarness({ env: { FAKE_DELAY_MS: "0", FAKE_NATIVE_BUSY: "1" } });
			await h.session.snapshot();
			await expect(h.session.command({ type: "restart" })).rejects.toMatchObject({ code: "session_busy" });
			await h.cleanup();
			active = null;

			const h2 = makeHarness({ env: { FAKE_DELAY_MS: "0", FAKE_SPAWN_LOG: spawnLog, FAKE_EOF_WARN: "transient save retry" } });
			await h2.session.snapshot();
			await h2.session.command({ type: "restart" });
			expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(2);
			expect(h2.session.summary().status).toBe("idle");
			expect(h2.events.some(e => e.kind === "notice" && e.level === "warning" && e.message.includes("transient save retry"))).toBe(true);
		} finally {
			rmSync(spawnLog, { force: true });
		}
	});

	test("runStartedAt and lastProgressAt track active turns and clear when idle", async () => {
		const h = makeHarness({ env: { FAKE_DELAY_MS: "25" } });
		const before = await h.session.snapshot();
		expect(before.summary.runStartedAt).toBeUndefined();
		expect(before.summary.lastProgressAt).toBeUndefined();

		await h.session.command({ type: "prompt", text: "telemetry check" });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "message_update");
		const mid = h.session.currentSnapshot().summary;
		expect(mid.status).toBe("running");
		expect(typeof mid.runStartedAt).toBe("number");
		expect(typeof mid.lastProgressAt).toBe("number");
		expect(mid.lastProgressAt!).toBeGreaterThanOrEqual(mid.runStartedAt!);

		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "agent_end");
		await h.waitForEvent(e => e.kind === "state" && !e.state.isStreaming);
		const after = h.session.currentSnapshot().summary;
		expect(after.status).toBe("idle");
		expect(after.runStartedAt).toBeUndefined();
		expect(after.lastProgressAt).toBeUndefined();
	});

	test("/btw streams side answers, supports follow-ups, targeted cancel, blocks restart while active, and rejects Feishu origin", async () => {
		const h = makeHarness({ env: { FAKE_DELAY_MS: "15" } });
		const snap = await h.session.snapshot();

		// Start a main turn AND ask a /btw side question concurrently.
		const mainDone = h.waitForEvent(e => e.kind === "omp" && e.frame.type === "agent_end");
		const btwDone = h.waitForEvent(e => e.kind === "btw_record" && e.record.status === "complete");
		const deltas: string[] = [];
		h.session.subscribe(e => { if (e.kind === "btw_delta") deltas.push(e.delta); });
		await h.session.command({ type: "prompt", text: "main turn task" });
		await h.session.command({
			type: "btw",
			question: "what does this lock do?",
			expectedSessionId: snap.summary.ompSessionId,
			expectedHistoryToken: snap.summary.historyToken,
		});
		const finished = await btwDone;
		await mainDone;
		expect(finished.kind).toBe("btw_record");
		let recordId = "";
		if (finished.kind === "btw_record") {
			recordId = finished.record.id;
			expect(finished.record.answer).toBe("Answer to: what does this lock do?");
		}
		expect(deltas.join("")).toBe("Answer to: what does this lock do?");

		// Follow-up in the same topic via recordId.
		const followDone = h.waitForEvent(
			e => e.kind === "btw_record" && e.record.id === recordId && (e.record.followUps?.length ?? 0) === 1 && e.record.followUps![0]!.status === "complete",
		);
		await h.session.command({ type: "btw", recordId, question: "and who releases it?" });
		await followDone;

		// Stale identity guard on btw is rejected.
		await expect(
			h.session.command({ type: "btw", question: "stale?", expectedSessionId: "00000000-0000-0000-0000-000000000000", expectedHistoryToken: "bad" }),
		).rejects.toMatchObject({ code: "stale_session" });

		// Feishu origin /btw prompt is rejected rather than silently consuming a model call.
		await expect(
			h.session.command(
				{ type: "prompt", text: "/btw from feishu", expectedSessionId: snap.summary.ompSessionId, expectedHistoryToken: snap.summary.historyToken },
				{ kind: "feishu", chatId: "oc_1" },
			),
		).rejects.toMatchObject({ code: "unsupported_origin" });

		// In-flight /btw blocks restart, ignores wrong-id cancel, and cancels with matching id.
		const started = h.waitForEvent(e => e.kind === "btw_record" && e.record.question === "HOLD_BTW" && e.record.status === "running");
		await h.session.command({ type: "prompt", text: "/btw HOLD_BTW" });
		const startedEv = await started;
		const holdId = startedEv.kind === "btw_record" ? startedEv.record.id : "";
		await expect(h.session.command({ type: "restart" })).rejects.toMatchObject({ code: "session_busy" });
		expect(await h.session.command({ type: "btw_cancel", recordId: "other-id" })).toEqual({ cancelled: false });
		const cancelled = h.waitForEvent(e => e.kind === "btw_record" && e.record.id === holdId && e.record.status === "cancelled");
		expect(await h.session.command({ type: "btw_cancel", recordId: holdId })).toEqual({ cancelled: true });
		await cancelled;
	});

	test("hiding a /btw topic is workspace-only: kept in omp, refused while it runs, and needs no process", async () => {
		const dormant = makeHarness();
		// A dormant session hides without spawning omp: the setting lives in the workspace record.
		expect(await dormant.session.command({ type: "btw_hide", recordId: "elsewhere", hidden: true })).toEqual({ hidden: ["elsewhere"] });
		expect(dormant.session.summary().status).toBe("dormant");
		await dormant.cleanup();

		const h = makeHarness();
		await h.session.snapshot();
		const done = h.waitForEvent(e => e.kind === "btw_record" && e.record.status === "complete");
		await h.session.command({ type: "prompt", text: "/btw what does this lock do?" });
		const finished = await done;
		const recordId = finished.kind === "btw_record" ? finished.record.id : "";
		expect(await h.session.command({ type: "btw_hide", recordId, hidden: true })).toEqual({ hidden: [recordId] });
		expect(h.events.at(-1)).toEqual({ kind: "btw_hidden", ids: [recordId] });
		const snap = h.session.currentSnapshot();
		expect(snap.btwHidden).toEqual([recordId]);
		expect(snap.btw?.map(r => r.id)).toContain(recordId); // omp's record is still there
		expect(h.session.record.hiddenBtw).toEqual([recordId]);

		const started = h.waitForEvent(e => e.kind === "btw_record" && e.record.question === "HOLD_BTW" && e.record.status === "running");
		await h.session.command({ type: "prompt", text: "/btw HOLD_BTW" });
		const held = await started;
		const holdId = held.kind === "btw_record" ? held.record.id : "";
		await expect(h.session.command({ type: "btw_hide", recordId: holdId, hidden: true })).rejects.toMatchObject({ code: "session_busy" });
		const cancelled = h.waitForEvent(e => e.kind === "btw_record" && e.record.id === holdId && e.record.status === "cancelled");
		await h.session.command({ type: "btw_cancel", recordId: holdId });
		await cancelled;

		expect(await h.session.command({ type: "btw_hide", recordId, hidden: false })).toEqual({ hidden: [] });
		expect(h.session.record.hiddenBtw).toBeUndefined();
	});

	test("suspend stops omp process while preserving session record, blocks while busy, allows rename without spawning, and wake restores it", async () => {
		const spawnLog = join(tmpdir(), `omp-ws-suspend-${crypto.randomUUID()}.log`);
		try {
			const h = makeHarness({ env: { FAKE_SPAWN_LOG: spawnLog } });
			const snap = await h.session.snapshot();
			expect(snap.summary.status).toBe("idle");
			expect((await Bun.file(spawnLog).text()).trim().split("\n")).toHaveLength(1);

			// Busy /btw blocks suspend.
			const started = h.waitForEvent(e => e.kind === "btw_record" && e.record.question === "HOLD_BTW" && e.record.status === "running");
			await h.session.command({ type: "prompt", text: "/btw HOLD_BTW" });
			const startedEv = await started;
			const holdId = startedEv.kind === "btw_record" ? startedEv.record.id : "";
			await expect(h.session.command({ type: "suspend" })).rejects.toMatchObject({ code: "session_busy" });
			const cancelled = h.waitForEvent(e => e.kind === "btw_record" && e.record.id === holdId && e.record.status === "cancelled");
			await h.session.command({ type: "btw_cancel", recordId: holdId });
			await cancelled;

			// Stale identity guard on suspend is rejected.
			await expect(
				h.session.command({ type: "suspend", expectedSessionId: "00000000-0000-0000-0000-000000000000", expectedHistoryToken: "bad" }),
			).rejects.toMatchObject({ code: "stale_session" });

			// Suspend stops omp cleanly and keeps the session record marked suspended.
			const res = await h.session.command({
				type: "suspend",
				expectedSessionId: snap.summary.ompSessionId,
				expectedHistoryToken: snap.summary.historyToken,
			});
			expect(res).toEqual({ suspended: true });
			expect(h.session.summary().status).toBe("suspended");
			expect(h.session.summary().historySynced).toBe(false);
			expect(h.session.summary().historyToken).not.toBe(snap.summary.historyToken);
			expect(h.session.record.suspended).toBe(true);

			// Non-wake commands and passive snapshot() must NOT spawn omp while suspended.
			expect((await h.session.snapshot()).summary.status).toBe("suspended");
			await expect(h.session.command({ type: "model_picker" })).rejects.toMatchObject({ code: "session_suspended" });
			await expect(h.session.command({ type: "abort" })).rejects.toMatchObject({ code: "session_suspended" });
			await expect(h.session.command({ type: "ui_response", response: { id: "old", cancelled: true } })).rejects.toMatchObject({ code: "ui_already_answered" });
			await expect(h.session.command({ type: "prompt", text: "hi" })).rejects.toMatchObject({ code: "session_suspended" });

			// Idempotent suspend and rename on a suspended session do not spawn omp.
			expect(await h.session.command({ type: "suspend" })).toEqual({ suspended: true });
			await h.session.command({ type: "rename", name: "Parked Session" });
			expect(h.session.summary().title).toBe("Parked Session");
			expect(h.session.summary().status).toBe("suspended");
			expect((await Bun.file(spawnLog).text()).trim().split("\n")).toHaveLength(1);

			// Wake respawns omp once, clears suspended flag, rotates history token, and emits reset.
			const resetEvent = h.waitForEvent(e => e.kind === "reset");
			await h.session.command({ type: "wake" });
			await resetEvent;
			expect(h.session.summary().status).toBe("idle");
			expect(h.session.summary().historySynced).toBeUndefined();
			expect(h.session.summary().historyToken).not.toBe(snap.summary.historyToken);
			expect(h.session.record.suspended).toBeUndefined();
			expect((await Bun.file(spawnLog).text()).trim().split("\n")).toHaveLength(2);
		} finally {
			rmSync(spawnLog, { force: true });
		}
	});

	test("suspend surfaces EOF errors as warning and failed wake preserves suspended state", async () => {
		const h = makeHarness({ env: { FAKE_EOF_WARN: "unable to persist history" } });
		await h.session.snapshot();
		const warnNotice = h.waitForEvent(e => e.kind === "notice" && e.level === "warning");
		const res = await h.session.command({ type: "suspend" });
		expect(res).toMatchObject({ suspended: true, warning: expect.stringContaining("unable to persist history") });
		await warnNotice;
		expect(h.session.summary().status).toBe("suspended");

		// Failed wake keeps session suspended (so reconnect/subscribe never auto-spawns).
		const failing = makeHarness({ env: { FAKE_PARTIAL_STARTUP_FAIL: "1" } });
		await failing.session.command({ type: "suspend" });
		expect(failing.session.summary().status).toBe("suspended");
		await expect(failing.session.command({ type: "wake" })).rejects.toMatchObject({ code: "spawn_failed" });
		expect(failing.session.summary().status).toBe("suspended");
		expect(failing.session.record.suspended).toBe(true);
	});
});
