import { describe, expect, test } from "bun:test";
import { wireEvent, wireSnapshot } from "../../src/server/wire.ts";
import { messageText } from "../../src/shared/messages.ts";
import type { AgentMessage, DisplayMessage, SessionSnapshot } from "../../src/shared/protocol.ts";

const longOutput = `${"x".repeat(5000)}\n\n[exit code 1]`;
const rows: DisplayMessage[] = [
	{ index: 0, message: { role: "assistant", content: [
		{ type: "thinking", thinking: "plan", thinkingSignature: "sig".repeat(1000) },
		{ type: "toolCall", id: "w1", name: "write", arguments: { path: "a.txt", content: "y".repeat(9000) } },
		{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "make" } },
	] } },
	{ index: 1, message: { role: "toolResult", toolCallId: "b1", toolName: "bash", isError: true, details: { big: "z".repeat(1000) },
		content: [{ type: "text", text: longOutput }, { type: "image", mimeType: "image/png", data: "A".repeat(4000) }] } },
	{ index: 2, message: { role: "toolResult", toolCallId: "w1", toolName: "write", content: [{ type: "text", text: "ok" }] } },
	{ index: 3, message: { role: "compactionSummary", summary: "earlier work", blocks: ["b".repeat(1000)], images: ["i".repeat(1000)] } },
	{ index: 4, message: { role: "user", content: "keep me" }, editKey: "entry:u" },
];

function snapshot(messages: DisplayMessage[]): SessionSnapshot {
	return { messages, hasMore: false, streaming: null, runningTools: [], pendingUi: [], state: null, subagents: [], canvas: null, commands: [] } as unknown as SessionSnapshot;
}

describe("browser wire projection", () => {
	test("cuts what collapsed rows never show, keeps what they do, and marks the cuts", () => {
		const before = structuredClone(rows);
		const [assistant, bash, write, compaction, user] = wireSnapshot(snapshot(rows)).messages.map(r => r.message as AgentMessage & Record<string, unknown>);
		expect(rows).toEqual(before); // the session's own rows are untouched

		const blocks = assistant!.content as Record<string, unknown>[];
		expect(blocks[0]).toEqual({ type: "thinking", thinking: "plan" });
		expect(blocks[1]!.argsElided).toBe(true);
		expect((blocks[1]!.arguments as Record<string, string>).path).toBe("a.txt");
		expect((blocks[1]!.arguments as Record<string, string>).content!.length).toBeLessThan(2100);
		expect(blocks[2]).toBe((rows[0]!.message.content as Record<string, unknown>[])[2]); // short calls are shared, not copied

		expect(bash!.elided).toBe(true);
		expect(bash!.details).toBeUndefined();
		expect((bash!.content as { type: string }[]).map(b => b.type)).toEqual(["text"]);
		const text = messageText(bash!);
		expect(text.length).toBeLessThan(2100);
		expect(text.endsWith("[exit code 1]")).toBe(true); // the tail carries the exit status
		expect(bash!.failureNote).toBe("exit 1");

		expect(write!.elided).toBeUndefined();
		expect(compaction).toEqual({ role: "compactionSummary", summary: "earlier work" });
		expect(user).toBe(rows[4]!.message);
	});

	test("a cut error result keeps the failure note of its full output", () => {
		const refused = `${"line\n".repeat(400)}Edit rejected for a.py: hash #1F74 is not from this session.\n${"row\n".repeat(400)}`;
		const plain = `${"x".repeat(3000)} boom`;
		const [edit, bash] = wireSnapshot(snapshot([
			{ index: 0, message: { role: "toolResult", toolCallId: "e", toolName: "edit", isError: true, content: [{ type: "text", text: refused }] } },
			{ index: 1, message: { role: "toolResult", toolCallId: "b", toolName: "bash", isError: true, content: [{ type: "text", text: plain }] } },
		])).messages.map(r => r.message);
		expect(messageText(edit!)).not.toContain("rejected");
		expect(edit!.failureNote).toBe("rejected");
		expect(bash!.failureNote).toBe(""); // a real fault stays one
		const [foreign] = wireSnapshot(snapshot([{ index: 0, message: { role: "toolResult", toolCallId: "r", toolName: "read", isError: true, failureNote: "external", content: [{ type: "text", text: "ENOENT" }] } }])).messages;
		expect(foreign!.message.failureNote).toBeUndefined(); // only the projection writes the note
	});

	test("message events and tool-result frames get the same projection; other events pass through", () => {
		const row = rows[1]!;
		const event = wireEvent({ kind: "message", message: row });
		if (event.kind !== "message") throw new Error("unreachable");
		expect(event.message.index).toBe(1);
		expect(event.message.message.elided).toBe(true);
		const frame = wireEvent({ kind: "omp", frame: { type: "message_end", message: row.message } });
		if (frame.kind !== "omp") throw new Error("unreachable");
		expect((frame.frame.message as Record<string, unknown>).elided).toBe(true);
		const delta = { kind: "omp", frame: { type: "message_update", delta: "hi" } } as const;
		expect(wireEvent(delta)).toBe(delta);
		const end = wireEvent({ kind: "omp", frame: { type: "tool_execution_end", toolCallId: "b1", toolName: "bash", result: row.message } });
		expect(end).toEqual({ kind: "omp", frame: { type: "tool_execution_end", toolCallId: "b1", toolName: "bash" } });
	});
});
