import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeishuBridge } from "../../src/feishu/bridge.ts";
import { LINK_CODE_TTL_MS, feishuLinksPath } from "../../src/feishu/links.ts";
import { FakeClock, FakeHub, FakeSession, FakeTransport, settle } from "./fakes.ts";

interface Setup {
	hub: FakeHub;
	transport: FakeTransport;
	clock: FakeClock;
	bridge: FeishuBridge;
	stateDir: string;
	session: FakeSession;
}

async function setup(prepare?: (hub: FakeHub, stateDir: string) => Promise<void>): Promise<Setup> {
	const stateDir = await mkdtemp(join(tmpdir(), "omp-ws-bridge-"));
	const hub = new FakeHub();
	const session = hub.add(new FakeSession("s1", { title: "demo" }));
	if (prepare) await prepare(hub, stateDir);
	const transport = new FakeTransport();
	const clock = new FakeClock();
	const bridge = new FeishuBridge(hub, transport, { stateDir, log: () => {}, clock });
	await bridge.start();
	return { hub, transport, clock, bridge, stateDir, session };
}

/** Runs the hub-registered /link command for a web session and returns the minted code. */
async function mintCode(s: Setup, sessionId = "s1"): Promise<string> {
	const handler = s.hub.commands.get("link");
	if (!handler) throw new Error("link command not registered");
	const sessionHandle = s.hub.get(sessionId);
	if (!sessionHandle) throw new Error("missing session");
	const notice = await handler(sessionHandle, "", { kind: "web" });
	const match = /\/link ([A-Z0-9]{6})/.exec(notice);
	if (!match) throw new Error(`no code in notice: ${notice}`);
	return match[1]!;
}

async function linkChat(s: Setup, chatId: string, sessionId = "s1"): Promise<void> {
	const code = await mintCode(s, sessionId);
	await s.transport.text(chatId, `/link ${code}`);
}

describe("feishu bridge linking", () => {
	test("web /link mints an instruction with a code", async () => {
		const s = await setup();
		const handler = s.hub.commands.get("link");
		expect(handler).toBeDefined();
		const notice = await handler!(s.session, "", { kind: "web" });
		expect(notice).toMatch(/Send "\/link [A-Z0-9]{6}" to the omp-ws bot in Feishu/);
	});

	test("/link <code> binds the chat and persists the link", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		expect(s.transport.lastText()).toContain('Linked to "demo"');
		expect(s.hub.feishuLinked).toContainEqual(["s1", true]);
		const raw = JSON.parse(await readFile(feishuLinksPath(s.stateDir), "utf8"));
		expect(raw.links).toHaveLength(1);
		expect(raw.links[0].chatId).toBe("oc_1");
		expect(raw.links[0].sessionId).toBe("s1");
	});

	test("an invalid or expired code is rejected", async () => {
		const s = await setup();
		await s.transport.text("oc_1", "/link XXXXXX");
		expect(s.transport.lastText()).toContain("Invalid or expired");

		const code = await mintCode(s);
		s.clock.advance(LINK_CODE_TTL_MS + 1);
		await s.transport.text("oc_1", `/link ${code}`);
		expect(s.transport.lastText()).toContain("Invalid or expired");
	});

	test("codes are one-time", async () => {
		const s = await setup();
		const code = await mintCode(s);
		await s.transport.text("oc_1", `/link ${code}`);
		expect(s.transport.lastText()).toContain("Linked");
		await s.transport.text("oc_2", `/link ${code}`);
		expect(s.transport.lastText()).toContain("Invalid or expired");
	});

	test("re-linking a session to another chat moves it and notifies the old chat", async () => {
		const s = await setup();
		await linkChat(s, "oc_old");
		await linkChat(s, "oc_new");
		const oldChatTexts = s.transport.texts.filter((t) => t.chatId === "oc_old");
		expect(oldChatTexts[oldChatTexts.length - 1]!.text).toContain("unlinked");
		// Old chat no longer routes prompts.
		await s.transport.text("oc_old", "hello");
		expect(s.session.commands.filter((c) => c.cmd.type === "prompt")).toHaveLength(0);
		await s.transport.text("oc_new", "hello");
		expect(s.session.commands.filter((c) => c.cmd.type === "prompt")).toHaveLength(1);
	});

	test("re-linking a chat to another session unmarks the old session", async () => {
		const s = await setup();
		s.hub.add(new FakeSession("s2", { title: "other" }));
		await linkChat(s, "oc_1", "s1");
		await linkChat(s, "oc_1", "s2");
		expect(s.hub.feishuLinked).toContainEqual(["s1", false]);
		expect(s.hub.feishuLinked).toContainEqual(["s2", true]);
	});

	test("/unlink from the chat removes the link", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		await s.transport.text("oc_1", "/unlink");
		expect(s.transport.lastText()).toContain("Unlinked");
		await s.transport.text("oc_1", "hello again");
		expect(s.transport.lastText()).toContain("not linked");
	});

	test("web /unlink without a link gets a friendly message", async () => {
		const s = await setup();
		const handler = s.hub.commands.get("unlink");
		const notice = await handler!(s.session, "", { kind: "web" });
		expect(notice).toContain("not linked");
	});

	test("web /unlink removes the link and notifies the chat", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		const handler = s.hub.commands.get("unlink");
		const notice = await handler!(s.session, "", { kind: "web" });
		expect(notice).toContain("Unlinked");
		expect(s.hub.feishuLinked).toContainEqual(["s1", false]);
		expect(s.transport.lastText()).toContain("unlinked");
	});

	test("links are restored from feishu.json on start; stale ones dropped", async () => {
		const s = await setup(async (hub, stateDir) => {
			hub.add(new FakeSession("s2", { title: "kept" }));
			await Bun.write(
				feishuLinksPath(stateDir),
				JSON.stringify({
					links: [
						{ chatId: "oc_live", sessionId: "s2", linkedAt: 1 },
						{ chatId: "oc_dead", sessionId: "gone", linkedAt: 1 },
					],
				}),
			);
		});
		expect(s.hub.feishuLinked).toContainEqual(["s2", true]);
		const raw = JSON.parse(await readFile(feishuLinksPath(s.stateDir), "utf8"));
		expect(raw.links).toHaveLength(1);
		expect(raw.links[0].chatId).toBe("oc_live");
		// Restored link routes prompts without re-linking.
		await s.transport.text("oc_live", "hi");
		const kept = s.hub.sessions.get("s2")!;
		expect(kept.commands[0]?.cmd).toMatchObject({ type: "prompt", text: "hi", expectedSessionId: "s2", expectedHistoryToken: "s2-initial" });
	});
});

describe("feishu bridge messages", () => {
	test("unlinked chats get help text", async () => {
		const s = await setup();
		await s.transport.text("oc_x", "hello?");
		expect(s.transport.lastText()).toContain("not linked");
		expect(s.transport.lastText()).toContain("/link");
	});

	test("prompts route to the session with a feishu origin", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		await s.transport.message({ chatId: "oc_1", senderId: "ou_alice", content: JSON.stringify({ text: "run the tests" }) });
		const call = s.session.commands.find((c) => c.cmd.type === "prompt");
		expect(call?.cmd).toMatchObject({ type: "prompt", text: "run the tests", expectedSessionId: "s1", expectedHistoryToken: "s1-initial" });
		expect(call?.origin).toEqual({ kind: "feishu", chatId: "oc_1", userId: "ou_alice" });
	});

	test("redelivered events are deduped by message_id", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		await s.transport.text("oc_1", "once", "msg_dup");
		await s.transport.text("oc_1", "once", "msg_dup");
		expect(s.session.commands.filter((c) => c.cmd.type === "prompt")).toHaveLength(1);
	});

	test("bot/app messages are ignored", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		await s.transport.message({ chatId: "oc_1", senderType: "app", content: JSON.stringify({ text: "echo" }) });
		expect(s.session.commands.filter((c) => c.cmd.type === "prompt")).toHaveLength(0);
	});

	test("an image prompt keeps the original history token when the same session moves during download", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		// The native session ID deliberately stays the same across an inline edit.
		const download = s.transport.downloadImage.bind(s.transport);
		s.transport.downloadImage = async (...args) => {
			const image = await download(...args);
			s.session.summaryData.historyToken = "edited-path";
			return image;
		};
		await s.transport.message({
			chatId: "oc_1",
			messageId: "msg_img",
			messageType: "image",
			content: JSON.stringify({ image_key: "img_key_1" }),
		});
		expect(s.transport.imageRequests).toEqual([{ messageId: "msg_img", fileKey: "img_key_1" }]);
		const call = s.session.commands.find((c) => c.cmd.type === "prompt");
		expect(call?.cmd).toEqual({
			type: "prompt",
			expectedSessionId: "s1",
			expectedHistoryToken: "s1-initial",
			text: "",
			images: [{ type: "image", mimeType: "image/png", data: "ZmFrZS1pbWFnZQ==" }],
		});
	});

	test("/abort sends an abort command", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		await s.transport.text("oc_1", "/abort");
		expect(s.session.commands.some((c) => c.cmd.type === "abort")).toBe(true);
		expect(s.transport.lastText()).toContain("Abort");
	});

	test("/restart handles case-insensitivity, rejects args/attachments, and surfaces errors", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		await s.transport.text("oc_1", "/RESTART");
		expect(s.session.commands.filter((c) => c.cmd.type === "restart")).toHaveLength(1);
		expect(s.transport.lastText()).toBe("Session restarted.");

		await s.transport.text("oc_1", "/restart extra");
		expect(s.session.commands.filter((c) => c.cmd.type === "restart")).toHaveLength(1);
		expect(s.transport.lastText()).toContain("without arguments or attachments");

		await s.transport.message({
			chatId: "oc_1",
			messageType: "post",
			content: JSON.stringify({
				content: [[{ tag: "text", text: "/restart" }, { tag: "img", image_key: "img_k1" }]],
			}),
		});
		expect(s.session.commands.filter((c) => c.cmd.type === "restart")).toHaveLength(1);
		expect(s.transport.imageRequests).toHaveLength(0);
		expect(s.transport.lastText()).toContain("without arguments or attachments");

		s.session.commandError = new Error("Wait for the session to finish or stop it before restarting.");
		await s.transport.text("oc_1", "/restart");
		expect(s.transport.lastText()).toContain("Wait for the session to finish");
	});

	test("reset after a completed turn retires the old card so post-restart dialogs open a new card", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		s.session.emit({ kind: "omp", frame: { type: "agent_start" } });
		s.session.emit({ kind: "message", message: { index: 0, message: { role: "assistant", content: [{ type: "text", text: "done" }] } } });
		s.session.emit({ kind: "omp", frame: { type: "agent_end", isTerminal: true } });
		await settle();
		expect(s.transport.sentCards).toHaveLength(1);
		const firstCardId = s.transport.sentCards[0]!.messageId;

		s.session.emit({ kind: "reset" });
		s.session.emit({ kind: "ui_pending", pendingUi: [{ id: "startup_1", method: "confirm", title: "Startup hook" }] });
		s.clock.advance(1000);
		await settle();
		expect(s.transport.sentCards).toHaveLength(2);
		expect(s.transport.sentCards[1]!.messageId).not.toBe(firstCardId);
		expect(s.transport.patches).toHaveLength(0);
	});

	test("reset mid-turn preserves partial text on the old card and clears display before post-restart dialogs", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		s.session.emit({ kind: "omp", frame: { type: "agent_start" } });
		s.session.emit({ kind: "message", message: { index: 0, message: { role: "user", content: "old question" } } });
		s.session.emit({
			kind: "omp",
			frame: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial answer" } },
		});
		s.session.emit({ kind: "reset" });
		await settle();
		expect(s.transport.sentCards).toHaveLength(1);
		expect(JSON.stringify(s.transport.sentCards[0]!.card)).toContain("partial answer");

		s.session.emit({ kind: "ui_pending", pendingUi: [{ id: "startup_2", method: "confirm", title: "Fresh dialog" }] });
		s.clock.advance(1000);
		await settle();
		expect(s.transport.sentCards).toHaveLength(2);
		expect(JSON.stringify(s.transport.sentCards[1]!.card)).not.toContain("old question");
		expect(JSON.stringify(s.transport.sentCards[1]!.card)).toContain("Fresh dialog");
	});

	test("/status reports the session summary", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		await s.transport.text("oc_1", "/status");
		expect(s.transport.lastText()).toContain("demo");
	});

	test("/sessions lists titles and statuses", async () => {
		const s = await setup();
		s.hub.add(new FakeSession("s2", { title: "second", status: "running" }));
		await linkChat(s, "oc_1");
		await s.transport.text("oc_1", "/sessions");
		const text = s.transport.lastText();
		expect(text).toContain("demo");
		expect(text).toContain("second [running]");
	});

	test("command failures surface as chat messages, not crashes", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		s.session.commandError = new Error("spawn failed");
		await s.transport.text("oc_1", "do things");
		expect(s.transport.lastText()).toContain("spawn failed");
	});

	test("stop() closes the transport and unsubscribes", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		expect(s.session.subscriberCount).toBe(1);
		await s.bridge.stop();
		await settle();
		expect(s.transport.stopped).toBe(true);
		expect(s.session.subscriberCount).toBe(0);
	});

	test("/sleep and /wake suspend, surface warnings, retire turn card, and wake the linked session", async () => {
		const s = await setup();
		await linkChat(s, "oc_1");
		await s.transport.text("oc_1", "/sleep");
		expect(s.session.commands.map(c => c.cmd)).toContainEqual({ type: "suspend" });
		expect(s.transport.lastText()).toContain("Session closed");

		// Suspending retires any completed turn card so a post-wake dialog sends a fresh card.
		s.session.emit({ kind: "omp", frame: { type: "agent_start" } });
		s.session.emit({ kind: "omp", frame: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "before sleep" }] } } });
		s.session.emit({ kind: "omp", frame: { type: "agent_end" } });
		await settle();
		expect(s.transport.sentCards).toHaveLength(1);
		s.session.emit({ kind: "summary", summary: { ...s.session.summary(), status: "suspended" } });
		await settle();
		s.session.emit({ kind: "ui_pending", pendingUi: [{ id: "wake_1", method: "confirm", title: "Wake confirm" }] });
		s.clock.advance(1000);
		await settle();
		expect(s.transport.sentCards).toHaveLength(2);

		await s.transport.text("oc_1", "/wake");
		expect(s.session.commands.map(c => c.cmd)).toContainEqual({ type: "wake" });
		expect(s.transport.lastText()).toContain("Session woken");
	});

	test("/model lists picker rows, switches by number or exact spec, and reports errors", async () => {
		const s = await setup();
		s.session.summaryData = { ...s.session.summaryData, model: { provider: "neo", id: "gemini" } };
		await linkChat(s, "oc_1");
		s.session.commandResult = {
			rows: [
				{ provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5", thinkingLevel: "high", role: "default" },
				{ provider: "neo", id: "gemini", current: true },
			],
			recent: 1,
			total: 9,
		};
		await s.transport.text("oc_1", "/model opus");
		expect(s.session.commands.at(-1)!.cmd).toEqual({ type: "model_picker", query: "opus", limit: 15 });
		const listing = s.transport.lastText();
		expect(listing).toContain("Current: neo/gemini");
		expect(listing).toContain("1. anthropic/claude-opus-5-5 — Claude Opus 5.5");
		expect(listing).toContain("2. neo/gemini ← current");
		expect(listing).toContain("7 more");

		s.session.commandResult = { provider: "anthropic", id: "claude-opus-5-5" };
		await s.transport.text("oc_1", "/model 1");
		expect(s.session.commands.at(-1)!.cmd).toEqual({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "high", role: "default" });
		expect(s.transport.lastText()).toBe("Model switched to anthropic/claude-opus-5-5 (thinking high) for this session.");

		await s.transport.text("oc_1", "/model 3");
		expect(s.session.commands.at(-1)!.cmd.type).toBe("set_model");
		expect(s.transport.lastText()).toContain("No model #3");

		s.session.commandResult = { provider: "openrouter", id: "qwen/qwen3:free" };
		await s.transport.text("oc_1", "/switch openrouter/qwen/qwen3:free");
		expect(s.session.commands.at(-1)!.cmd).toEqual({ type: "set_model", provider: "openrouter", modelId: "qwen/qwen3:free" });
		await s.transport.text("oc_1", "/model anthropic/claude-opus-5-5:XHIGH");
		expect(s.session.commands.at(-1)!.cmd).toEqual({ type: "set_model", provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "xhigh" });

		s.session.commandError = new Error("Session is closed. Wake it first.");
		await s.transport.text("oc_1", "/models");
		expect(s.transport.lastText()).toBe("⚠ Session is closed. Wake it first.");
		expect(s.session.commands.filter(c => c.cmd.type === "prompt")).toHaveLength(0);
	});
});
