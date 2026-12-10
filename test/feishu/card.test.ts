import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CARD_JSON_LIMIT, TRIM_NOTE, buildTurnCard, trimTop } from "../../src/feishu/card.ts";
import { FeishuBridge } from "../../src/feishu/bridge.ts";
import type { SessionEvent } from "../../src/shared/protocol.ts";
import { FakeClock, FakeHub, FakeSession, FakeTransport, settle } from "./fakes.ts";

interface Setup {
	hub: FakeHub;
	transport: FakeTransport;
	clock: FakeClock;
	session: FakeSession;
	bridge: FeishuBridge;
}

async function linkedSetup(): Promise<Setup> {
	const stateDir = await mkdtemp(join(tmpdir(), "omp-ws-card-"));
	const hub = new FakeHub();
	const session = hub.add(new FakeSession("s1", { title: "demo" }));
	const transport = new FakeTransport();
	const clock = new FakeClock();
	const bridge = new FeishuBridge(hub, transport, { stateDir, log: () => {}, clock });
	await bridge.start();
	const handler = hub.commands.get("link");
	const notice = await handler!(session, "", { kind: "web" });
	const code = /\/link ([A-Z0-9]{6})/.exec(notice)![1]!;
	await transport.text("oc_1", `/link ${code}`);
	transport.texts.length = 0;
	return { hub, transport, clock, session, bridge };
}

function userTurn(text: string): SessionEvent {
	return { kind: "message", message: { index: 0, message: { role: "user", content: text, attribution: "user" } } };
}

function textDelta(delta: string): SessionEvent[] {
	return [
		{ kind: "omp", frame: { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0, block: { type: "text", text: "" } } } },
		{ kind: "omp", frame: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } } },
	];
}

describe("card throttling", () => {
	test("at most one patch per 500 ms, plus a final patch on completion", async () => {
		const s = await linkedSetup();
		s.session.emit({ kind: "omp", frame: { type: "agent_start" } });
		s.session.emit(userTurn("do it"));
		await settle();
		expect(s.transport.sentCards).toHaveLength(1); // card created for the turn
		expect(s.transport.patches).toHaveLength(0);

		// A burst of deltas within the window produces no immediate patches…
		for (const ev of textDelta("hello ")) s.session.emit(ev);
		for (let i = 0; i < 10; i++) {
			s.session.emit({ kind: "omp", frame: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `w${i} ` } } });
		}
		await settle();
		expect(s.transport.patches).toHaveLength(0);
		s.clock.advance(499);
		await settle();
		expect(s.transport.patches).toHaveLength(0);
		// …until the 500 ms window elapses: exactly one patch.
		s.clock.advance(1);
		await settle();
		expect(s.transport.patches).toHaveLength(1);

		// Another burst, another single patch after the next window.
		for (let i = 0; i < 5; i++) {
			s.session.emit({ kind: "omp", frame: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "more " } } });
		}
		s.clock.advance(500);
		await settle();
		expect(s.transport.patches).toHaveLength(2);

		// Turn completion flushes immediately, without waiting for the window.
		s.session.emit({ kind: "omp", frame: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "done" } } });
		s.session.emit({ kind: "omp", frame: { type: "agent_end" } });
		await settle();
		expect(s.transport.patches).toHaveLength(3);
		const finalCard = JSON.stringify(s.transport.patches[2]!.card);
		expect(finalCard).toContain("done");
	});

	test("a new turn starts a new card", async () => {
		const s = await linkedSetup();
		s.session.emit(userTurn("first"));
		s.session.emit({ kind: "omp", frame: { type: "agent_end" } });
		await settle();
		s.clock.advance(600);
		s.session.emit(userTurn("second"));
		await settle();
		expect(s.transport.sentCards).toHaveLength(2);
	});

	test("final card links to the web session when publicUrl is set", async () => {
		const s = await linkedSetup();
		s.hub.url = "https://ws.example.com";
		s.session.emit(userTurn("go"));
		s.session.emit({ kind: "omp", frame: { type: "agent_end" } });
		await settle();
		expect(JSON.stringify(s.transport.lastCard())).toContain("https://ws.example.com/#s1");
	});

	test("tool activity renders with status marks", async () => {
		const s = await linkedSetup();
		s.session.emit(userTurn("tools"));
		s.session.emit({ kind: "omp", frame: { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "git status" } } });
		s.session.emit({ kind: "omp", frame: { type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: {} } });
		s.session.emit({ kind: "omp", frame: { type: "tool_execution_start", toolCallId: "t2", toolName: "bash", args: { command: "false" } } });
		s.session.emit({ kind: "omp", frame: { type: "tool_execution_end", toolCallId: "t2", toolName: "bash", result: { isError: true } } });
		s.session.emit({ kind: "omp", frame: { type: "tool_execution_start", toolCallId: "t3", toolName: "bash", args: { command: "rg nothing" } } });
		s.session.emit({ kind: "omp", frame: { type: "tool_execution_end", toolCallId: "t3", toolName: "bash", isError: true, result: { content: [{ type: "text", text: "(no output)\n\n[exit code 1]" }] } } });
		s.session.emit({ kind: "omp", frame: { type: "agent_end" } });
		await settle();
		const json = JSON.stringify(s.transport.lastCard());
		expect(json).toContain("✓ bash: git status");
		expect(json).toContain("✗ bash: false");
		expect(json).toContain("! bash: rg nothing (exit 1)");
	});
});

describe("card trimming", () => {
	test("an oversized UTF-8 approval falls back to the web without a misleading confirm button", () => {
		const card = buildTurnCard({ title: "t", status: "waiting", prompt: "", reply: "", running: true, tools: [],
			pendingUi: [{ id: "x", method: "confirm", title: "Approve?", message: "中".repeat(11000) }] });
		const json = JSON.stringify(card);
		expect(Buffer.byteLength(json)).toBeLessThanOrEqual(CARD_JSON_LIMIT);
		expect(json).toContain("web workspace");
		expect(json).not.toContain('"kind":"confirm"');
	});

	test("trimTop keeps the tail and notes the cut", () => {
		const text = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
		const trimmed = trimTop(text, 300);
		expect(trimmed.length).toBeLessThanOrEqual(300);
		expect(trimmed.startsWith(TRIM_NOTE)).toBe(true);
		expect(trimmed).toContain("line 199");
		expect(trimmed).not.toContain("line 0\n");
	});

	test("huge replies stay under the card size limit", async () => {
		const s = await linkedSetup();
		s.session.emit(userTurn("write a lot"));
		for (const ev of textDelta(`start-marker ${"x".repeat(3000)}\n`)) s.session.emit(ev);
		for (let i = 0; i < 20; i++) {
			s.session.emit({
				kind: "omp",
				frame: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `chunk-${i} ${"y".repeat(3000)}\n` } },
			});
		}
		s.session.emit({ kind: "omp", frame: { type: "agent_end" } });
		await settle();
		const json = JSON.stringify(s.transport.lastCard());
		expect(json.length).toBeLessThanOrEqual(CARD_JSON_LIMIT);
		expect(json).toContain("trimmed");
		expect(json).toContain("chunk-19"); // tail kept
		expect(json).not.toContain("start-marker"); // head cut
	});

	test("buildTurnCard shrinks the reply budget until the JSON fits", () => {
		const card = buildTurnCard({
			title: "t",
			status: "completed",
			prompt: "p".repeat(5000),
			reply: "r".repeat(100_000),
			tools: [],
			running: false,
			pendingUi: [],
		});
		expect(JSON.stringify(card).length).toBeLessThanOrEqual(CARD_JSON_LIMIT);
	});
});
