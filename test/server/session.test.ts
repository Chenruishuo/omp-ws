import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CanvasManager } from "../../src/server/canvas.ts";
import { WorkspaceError, type WorkspaceCommandHandler } from "../../src/server/hub-types.ts";
import { WorkspaceSession, type SessionRecord } from "../../src/server/session.ts";
import { isRecord } from "../../src/shared/messages.ts";
import type { DisplayMessage, MessageEditSource, RewindResult, RewindTargets, SessionEvent } from "../../src/shared/protocol.ts";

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

async function openEdit(h: Harness, row: DisplayMessage): Promise<MessageEditSource> {
	if (!row.editKey) throw new Error(`Missing edit affordance at index ${row.index}`);
	return await h.session.command({ type: "edit_message", index: row.index, editKey: row.editKey, sourceSessionId: h.session.record.ompSessionId }) as MessageEditSource;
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
		expect(h.events.some(e => e.kind === "history")).toBe(true);
	});

	test("rewind lists the active path, branches before a user request and restores its image without resending", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_ECHO_COMMANDS: "1" } });
		const image = { type: "image" as const, mimeType: "image/png", data: "aGVsbG8=" };
		await h.session.command({ type: "prompt", text: "edit me", images: [image] });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
		const { sourceSessionId, targets } = await h.session.command({ type: "rewind_targets" }) as RewindTargets;
		expect(targets.map(t => [t.entryId, t.role])).toEqual([["e4", "assistant"], ["e3", "user"], ["e2", "assistant"], ["e1", "user"]]);
		expect(targets[1]?.preview).toContain("edit me");
		expect(JSON.stringify(targets)).not.toContain(image.data);
		await expect(h.session.command({ type: "rewind", sourceSessionId, entryId: "sibling" })).rejects.toMatchObject({ code: "stale_rewind" });
		const result = await h.session.command({ type: "rewind", sourceSessionId, entryId: "e3" }) as RewindResult;
		const after = h.session.currentSnapshot();
		expect(after.summary.ompSessionId).not.toBe(sourceSessionId);
		expect(result).toEqual({ cancelled: false, sessionId: after.summary.ompSessionId, text: "edit me", images: [image] });
		expect(after.state?.sessionId).toBe(after.summary.ompSessionId);
		expect(after.messages).toHaveLength(2);
		expect(h.events.filter(e => isFakeReceived(e, "edit me"))).toHaveLength(1);
		// Native branch preserves IDs. e2 still exists, but a picker from the original tab must not target it.
		await expect(h.session.command({ type: "rewind", sourceSessionId, entryId: "e2" })).rejects.toMatchObject({ code: "stale_rewind" });
	});

	test("a branch hook may cancel; another tab cannot switch or send input during its decision", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "4", FAKE_REWIND_CONFIRM: "1" } });
		const before = await h.session.snapshot();
		const selection = { type: "rewind" as const, sourceSessionId: before.summary.ompSessionId, entryId: "e2" };
		const pending = h.session.command(selection);
		await h.waitForEvent(e => e.kind === "ui_pending" && e.pendingUi.some(r => r.id === "ui_1"));
		await expect(h.session.command(selection)).rejects.toMatchObject({ code: "session_busy" });
		await expect(h.session.command({ type: "prompt", text: "late prompt" })).rejects.toMatchObject({ code: "session_busy" });
		await h.session.command({ type: "ui_response", response: { id: "ui_1", confirmed: false } });
		expect(await pending).toEqual({ cancelled: true });
		expect(h.session.currentSnapshot().summary.ompSessionId).toBe(selection.sourceSessionId);
		expect(h.session.currentSnapshot().messages).toEqual(before.messages);
		const accepted = h.session.command(selection);
		await h.waitForEvent(e => e.kind === "ui_pending" && e.pendingUi.some(r => r.id === "ui_2"));
		await h.session.command({ type: "ui_response", response: { id: "ui_2", confirmed: true } });
		expect(await accepted).toEqual({ cancelled: false, sessionId: h.session.summary().ompSessionId });
		expect(h.session.currentSnapshot().messages.map(m => m.message)).toEqual(before.messages.slice(0, 2).map(m => m.message));
	});

	test("selecting the current non-user leaf leaves its original native file open", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2" } });
		const before = await h.session.snapshot();
		const sourceSessionId = before.summary.ompSessionId;
		expect(await h.session.command({ type: "rewind", sourceSessionId, entryId: "e2" })).toEqual({ cancelled: false, sessionId: sourceSessionId, unchanged: true });
		expect(h.session.currentSnapshot().messages).toEqual(before.messages);
		expect(h.events.some(e => e.kind === "reset")).toBe(false);
	});

	test("loss of the native acknowledgement cannot silently reopen the source as the child", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_REWIND_DISCONNECT: "1" } });
		const sourceSessionId = (await h.session.snapshot()).summary.ompSessionId;
		await expect(h.session.command({ type: "rewind", entryId: "e1", sourceSessionId })).rejects.toMatchObject({ code: "rewind_unknown" });
		expect(h.session.currentSnapshot().messages).toEqual([]);
		await expect(h.session.snapshot()).rejects.toMatchObject({ code: "stale_session" });
	});

	test.each(["get_state", "get_messages_page"])("post-commit %s failure preserves the draft and retry loads only the child", async failure => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "4", FAKE_AFTER_REWIND_FAIL: failure } });
		const before = await h.session.snapshot();
		const sourceSessionId = before.summary.ompSessionId;
		const result = await h.session.command({ type: "rewind", sourceSessionId, entryId: "e3" }) as RewindResult;
		if (result.cancelled) throw new Error("commit incorrectly reported as cancelled");
		expect(result.historyError).toContain("Rewind committed");
		expect(result.text).toBe("history user 2");
		expect(result.sessionId).not.toBe(sourceSessionId);
		expect(result.sessionId === undefined).toBe(failure === "get_state");
		expect(h.session.currentSnapshot().messages).toEqual([]);
		expect(h.events.some(e => e.kind === "reset")).toBe(true);
		await expect(h.session.command({ type: "prompt", expectedSessionId: sourceSessionId, text: "old tab draft" })).rejects.toMatchObject({ code: "stale_session" });
		await h.session.command({ type: "reload_history" });
		const recovered = h.session.currentSnapshot();
		expect(recovered.messages.map(m => m.message)).toEqual(before.messages.slice(0, 2).map(m => m.message));
		expect(recovered.summary.ompSessionId).not.toBe(sourceSessionId);
		expect(recovered.summary.error).toBeUndefined();
		expect(h.events.some(e => e.kind === "history")).toBe(true);
	});

	test("native identity is checked before both workspace slash handlers and prompt admission", async () => {
		let linked = false;
		const h = makeHarness({ env: { FAKE_EXTERNAL_SWITCH: "1", FAKE_ECHO_COMMANDS: "1" }, commands: { link: async () => { linked = true; return "linked"; } } });
		const expectedSessionId = (await h.session.snapshot()).summary.ompSessionId;
		await expect(h.session.command({ type: "prompt", expectedSessionId, text: "/link" })).rejects.toMatchObject({ code: "stale_session" });
		await expect(h.session.command({ type: "prompt", expectedSessionId, text: "stale draft" })).rejects.toMatchObject({ code: "stale_session" });
		expect(linked).toBe(false);
		expect(h.events.some(e => isFakeReceived(e, "stale draft"))).toBe(false);
		await h.session.command({ type: "prompt", expectedSessionId: h.session.summary().ompSessionId, text: "intended draft" });
		expect(h.events.some(e => isFakeReceived(e, "intended draft"))).toBe(true);
	});

	test("a pending picker read never reserves the session against input or abort", async () => {
		const h = makeHarness({ env: { FAKE_ENTRIES_GATE: "1", FAKE_ECHO_COMMANDS: "1" } });
		await h.session.snapshot();
		const listing = h.session.command({ type: "rewind_targets" });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "fake_entries_waiting");
		await h.session.command({ type: "prompt", text: "HOLD_TICKET" });
		await h.session.command({ type: "abort" });
		expect(await listing).toMatchObject({ targets: [] });
		expect(h.events.some(e => isFakeReceived(e, "HOLD_TICKET"))).toBe(true);
	});

	test("a different ticket's failed prompt_result cannot unlock an admitted command", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2" } });
		await h.session.command({ type: "prompt", text: "HOLD_TICKET" });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "prompt_result" && e.frame.status === "failed");
		await expect(h.session.command({ type: "rewind", sourceSessionId: h.session.record.ompSessionId, entryId: "e1" })).rejects.toMatchObject({ code: "session_busy" });
		await h.session.command({ type: "abort" });
		expect(await h.session.command({ type: "rewind_targets" })).toMatchObject({ sourceSessionId: h.session.id });
	});

	test("a user-invoked skill rewinds to its original slash draft instead of forking the expanded instructions", async () => {
		const h = makeHarness();
		const prompt = "/skill:review this file";
		await h.session.command({ type: "prompt", text: prompt });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
		const { sourceSessionId, targets } = await h.session.command({ type: "rewind_targets" }) as RewindTargets;
		const request = targets.find(t => t.role === "user" && t.preview === prompt);
		expect(request).toBeDefined();
		expect(await h.session.command({ type: "rewind", sourceSessionId, entryId: request!.entryId })).toMatchObject({ text: prompt, cancelled: false });
		expect(h.session.currentSnapshot().messages).toEqual([]);
	});

	test("unadvertised CLI-only slash input cannot escape through RPC prompts or the follow-up queue", async () => {
		const h = makeHarness({ env: { FAKE_ECHO_COMMANDS: "1" } });
		for (const text of ["/rewind", "/branch", "/tree", "/new", "/resume", "/delete", "/fork", "/queue /rewind", " /branch:/tmp/x", "/branch:custom-extra", "/branch:custom\narg"]) {
			await expect(h.session.command({ type: "prompt", text })).rejects.toMatchObject({ code: "unsupported_command" });
		}
		expect(h.events.some(e => e.kind === "omp" && e.frame.type === "fake_received")).toBe(false);
		for (const text of ["/models:fake", "/branch:custom arg", "/skill:review\ninput", "/tmp/sample.ts is failing"]) {
			await h.session.command({ type: "prompt", text });
			expect(h.events.some(e => isFakeReceived(e, text))).toBe(true);
		}
	});

	test("a registered extension named rewind remains callable", async () => {
		const h = makeHarness({ env: { FAKE_ECHO_COMMANDS: "1", FAKE_REGISTERED_REWIND: "1" } });
		await h.session.command({ type: "prompt", text: "/rewind extension-argument" });
		expect(h.events.some(e => isFakeReceived(e, "/rewind extension-argument"))).toBe(true);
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
		await expect(h.session.command({ type: "rewind", sourceSessionId: h.session.record.ompSessionId, entryId: "e1" })).rejects.toMatchObject({ code: "session_busy" });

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

	test("older duplicate prompts resolve to their own native entry and resend once in the new session", async () => {
		const user = { role: "user", content: "same", timestamp: 1 };
		const h = makeHarness({ env: { FAKE_HISTORY_JSON: JSON.stringify([user, { ...user, timestamp: 2 }]), FAKE_HISTORY_COUNT: "200", FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const sourceSessionId = before.summary.ompSessionId;
		const { messages } = await h.session.command({ type: "older_messages", before: before.messages[0]!.index }) as { messages: DisplayMessage[] };
		expect(messages.map(m => m.index)).toEqual([0, 1]);
		await expect(h.session.command({ type: "edit_message", index: 1, editKey: messages[0]!.editKey!, sourceSessionId })).rejects.toMatchObject({ code: "stale_rewind" });
		expect(await openEdit(h, messages[0]!)).toEqual({ entryId: "e1", text: "same", images: [] });
		const edit = await openEdit(h, messages[1]!);
		expect(edit).toEqual({ entryId: "e2", text: "same", images: [] });
		expect(h.session.currentSnapshot()).toEqual(before);
		const resend = { type: "resend_message" as const, sourceSessionId, entryId: edit.entryId, text: "revised" };
		expect(await h.session.command(resend)).toEqual({ status: "sent" });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
		const after = h.session.currentSnapshot();
		expect(after.messages.map(m => m.message.role)).toEqual(["user", "user", "assistant"]);
		expect(after.messages[0]?.message).toEqual(user);
		expect(after.messages[1]?.message.content).toEqual([{ type: "text", text: "revised" }]);
		expect(after.summary.ompSessionId).not.toBe(sourceSessionId);
		expect(h.events.filter(e => isFakeReceived(e, "revised"))).toMatchObject([{ frame: { sessionId: after.summary.ompSessionId } }]);
		await expect(h.session.command(resend)).rejects.toMatchObject({ code: "stale_rewind" });
	});

	test.each([true, false])("live edits preserve server-owned image bytes (unchanged: %p)", async unchanged => {
		const h = makeHarness({ env: { FAKE_ECHO_COMMANDS: "1", FAKE_DELAY_MS: "0" } });
		const images = [{ type: "image" as const, mimeType: "image/png", data: "Zmlyc3Q=" }, { type: "image" as const, mimeType: "image/jpeg", data: "c2Vjb25k" }];
		const original = "  line 1\r\nline 2\r  ";
		await h.session.command({ type: "prompt", text: original, images });
		await h.waitForEvent(e => e.kind === "omp" && e.frame.type === "session_settled");
		const live = h.events.find(e => e.kind === "message" && e.message.message.role === "user");
		if (live?.kind !== "message") throw new Error("Missing live prompt");
		const sourceSessionId = h.session.record.ompSessionId;
		const edit = await openEdit(h, live.message);
		expect(edit).toEqual({ entryId: "e1", text: original, images });
		const text = unchanged ? edit.text : ""; // images alone are a valid revised turn
		expect(await h.session.command({ type: "resend_message", sourceSessionId, entryId: edit.entryId, text })).toEqual({ status: "sent" });
		const sent = h.events.filter(e => isFakeReceived(e, text) && e.kind === "omp" && e.frame.sessionId !== sourceSessionId);
		expect(sent).toMatchObject([{ frame: { command: { message: text, images } } }]);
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
		expect(await h.session.command({ type: "resend_message", sourceSessionId: before.summary.ompSessionId, entryId: edit.entryId, text: edit.text })).toEqual({ status: "sent" });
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

	test("invalid edit input never branches or executes workspace commands; /clear makes an open entry stale", async () => {
		let linked = false;
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_ECHO_COMMANDS: "1" }, commands: { link: async () => { linked = true; return "linked"; } } });
		const before = await h.session.snapshot();
		const edit = await openEdit(h, before.messages[0]!);
		const send = { type: "resend_message" as const, sourceSessionId: before.summary.ompSessionId, entryId: edit.entryId };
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

	test("read-only edit may open during a turn; Send is gated until pending work settles", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2" } });
		const before = await h.session.snapshot();
		await h.session.command({ type: "prompt", text: "HOLD_TICKET" });
		const edit = await openEdit(h, before.messages[0]!);
		await expect(h.session.command({ type: "resend_message", sourceSessionId: before.summary.ompSessionId, entryId: edit.entryId, text: "late" })).rejects.toMatchObject({ code: "session_busy" });
		expect(h.session.currentSnapshot().messages).toEqual(before.messages);
	});

	test("cancelling a branch hook preserves the old edit; the accepted mutation stays exclusive through prompt acknowledgement", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "3", FAKE_REWIND_CONFIRM: "1", FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const { entryId } = await openEdit(h, before.messages[2]!);
		const send = { type: "resend_message" as const, sourceSessionId: before.summary.ompSessionId, entryId, text: "GATE_INPUT" };
		const cancelled = h.session.command(send);
		await h.waitForEvent(e => e.kind === "ui_pending" && e.pendingUi.some(r => r.id === "ui_1"));
		await expect(h.session.command(send)).rejects.toMatchObject({ code: "session_busy" });
		await h.session.command({ type: "ui_response", response: { id: "ui_1", confirmed: false } });
		expect(await cancelled).toEqual({ status: "cancelled" });
		expect(h.session.currentSnapshot().messages).toEqual(before.messages);
		expect(h.session.record.ompSessionId).toBe(send.sourceSessionId);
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

	test.each(["sibling", "reset"])("a moved native leaf (%s) invalidates an open row without any display or session-ID change", async leaf => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_MOVE_LEAF: leaf, FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const { entryId } = await openEdit(h, before.messages[0]!);
		await expect(h.session.command({ type: "resend_message", sourceSessionId: before.summary.ompSessionId, entryId, text: "wrong turn" })).rejects.toMatchObject({ code: "stale_rewind" });
		expect(h.session.record.ompSessionId).toBe(before.summary.ompSessionId);
		expect(h.events.some(e => isFakeReceived(e, "wrong turn"))).toBe(false);
	});

	test("an oversized edited payload is refused before the branch", async () => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_MAX_FRAME: "4096", FAKE_MAX_REASSEMBLED: "4096" } });
		const before = await h.session.snapshot();
		const { entryId } = await openEdit(h, before.messages[0]!);
		await expect(h.session.command({ type: "resend_message", entryId, text: "x".repeat(4096), sourceSessionId: before.summary.ompSessionId })).rejects.toMatchObject({ code: "frame_too_large" });
		expect(h.session.record.ompSessionId).toBe(before.summary.ompSessionId);
		expect(h.session.currentSnapshot().messages).toEqual(before.messages);
	});

	test.each(["unchanged", "retained_suffix", "new_notice"])("branch hooks cannot feed the discarded context into an edited prompt (%s)", async behavior => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "4", FAKE_BRANCH_CONTEXT: behavior, FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const { entryId } = await openEdit(h, before.messages[2]!);
		const result = await h.session.command({ type: "resend_message", sourceSessionId: before.summary.ompSessionId, entryId, text: "fresh turn" });
		expect(h.session.record.ompSessionId).not.toBe(before.summary.ompSessionId);
		if (behavior === "new_notice") expect(result).toEqual({ status: "sent" });
		else expect(result).toMatchObject({ status: "not_sent", reason: expect.stringContaining("old conversation context") });
		expect(h.events.filter(e => isFakeReceived(e, "fresh turn"))).toHaveLength(behavior === "new_notice" ? 1 : 0);
	});

	test.each(["get_state", "get_messages_page", "prompt"])("explicit post-commit %s failure is unsent and cannot reuse the old edit", async failure => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", FAKE_AFTER_REWIND_FAIL: failure, FAKE_ECHO_COMMANDS: "1" } });
		const before = await h.session.snapshot();
		const { entryId } = await openEdit(h, before.messages[0]!);
		const send = { type: "resend_message" as const, sourceSessionId: before.summary.ompSessionId, entryId, text: "rejected" };
		expect(await h.session.command(send)).toMatchObject({ status: "not_sent", reason: expect.stringContaining("Injected read failure") });
		await expect(h.session.command(send)).rejects.toBeInstanceOf(WorkspaceError);
		expect(h.events.some(e => isFakeReceived(e, send.text))).toBe(false);
	});

	test.each(["branch", "prompt"])("ambiguous %s acknowledgement never enables a duplicate retry", async phase => {
		const h = makeHarness({ env: { FAKE_HISTORY_COUNT: "2", ...(phase === "branch" ? { FAKE_AFTER_REWIND_FAIL: "branch" } : {}) } });
		const before = await h.session.snapshot();
		const { entryId } = await openEdit(h, before.messages[0]!);
		const send = { type: "resend_message" as const, sourceSessionId: before.summary.ompSessionId, entryId, text: "CRASH" };
		await expect(h.session.command(send)).rejects.toMatchObject({ code: "rewind_unknown" });
		await expect(h.session.command(send)).rejects.toBeInstanceOf(WorkspaceError);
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
});
