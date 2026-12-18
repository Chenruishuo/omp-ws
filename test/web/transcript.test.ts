import { describe, expect, test } from "bun:test";
import type { AssistantMessage, DisplayMessage } from "../../src/shared/protocol.ts";
import { buildTranscript, toolResultText } from "../../web/lib/transcript.ts";

const dm = (index: number, message: DisplayMessage["message"]): DisplayMessage => ({ index, message });

describe("buildTranscript", () => {
	test("pairs tool calls with their toolResult by toolCallId; results are not separate messages", () => {
		const items = buildTranscript({
			messages: [
				dm(0, { role: "user", content: "run it" }),
				dm(1, {
					role: "assistant",
					content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "echo hi" } }],
				}),
				dm(2, { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "hi\n" }] }),
				dm(3, { role: "assistant", content: [{ type: "text", text: "done" }] }),
			],
		});
		expect(items.map(i => i.kind)).toEqual(["user", "tools", "text"]);
		const tools = items[1];
		if (tools?.kind !== "tools") throw new Error("expected tools");
		expect(tools.rows.length).toBe(1);
		expect(tools.rows[0]?.status).toBe("ok");
		expect(tools.rows[0]?.label).toBe("bash: echo hi");
		expect(toolResultText(tools.rows[0]!)).toBe("hi\n");
	});

	test("error results mark the row", () => {
		const items = buildTranscript({
			messages: [
				dm(0, { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }] }),
				dm(1, { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "boom" }], isError: true }),
			],
		});
		const tools = items[0];
		if (tools?.kind !== "tools") throw new Error("expected tools");
		expect(tools.rows[0]?.status).toBe("error");
	});

	test("ordinary failures (non-zero exit, refused edit) are soft with a note; tool faults stay errors", () => {
		const cases: [string, string, string, string | undefined][] = [
			["bash", "(no output)\n\n[exit code 1]", "soft", "exit 1"],
			["bash", "out\n\nWall time: 2 seconds\n\nCommand exited with code 2", "soft", "exit 2"],
			["bash", "sh: foo: command not found\n\n[exit code 127]", "error", undefined],
			["bash", "Command timed out after 300s", "error", undefined],
			["edit", "This edit anchors to lines 30 of a.py that [a.py#406D] never displayed", "soft", "rejected"],
			["edit", "`PUT 1.=2:` rejected: the body restates lines next to the range", "soft", "rejected"],
			["edit", "EAGAIN: resource temporarily unavailable, open 'a.py'", "error", undefined],
		];
		const items = buildTranscript({
			messages: cases.flatMap(([name, text], i) => [
				dm(2 * i, { role: "assistant", content: [{ type: "toolCall", id: `t${i}`, name, arguments: {} }] }),
				dm(2 * i + 1, { role: "toolResult", toolCallId: `t${i}`, toolName: name, content: [{ type: "text", text }], isError: true }),
			]),
		});
		const tools = items[0];
		if (tools?.kind !== "tools") throw new Error("expected tools");
		expect(tools.rows.map(r => [r.status, r.note])).toEqual(cases.map(([, , status, note]) => [status, note]));
	});

	test("running tools spin; unresolved historical calls are pending", () => {
		const items = buildTranscript({
			messages: [
				dm(0, {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "old", name: "read", arguments: {} },
						{ type: "toolCall", id: "live", name: "bash", arguments: {} },
					],
				}),
			],
			runningTools: [{ toolCallId: "live", toolName: "bash", args: {}, startedAt: 0, partial: { content: [{ type: "text", text: "…" }] } }],
		});
		const tools = items[0];
		if (tools?.kind !== "tools") throw new Error("expected tools");
		expect(tools.rows.map(r => r.status)).toEqual(["pending", "running"]);
		expect(toolResultText(tools.rows[1]!)).toBe("…");
	});

	test("consecutive tool rows group across adjacent assistant messages", () => {
		const items = buildTranscript({
			messages: [
				dm(0, { role: "assistant", content: [{ type: "toolCall", id: "a", name: "bash", arguments: {} }] }),
				dm(1, { role: "toolResult", toolCallId: "a", toolName: "bash", content: [] }),
				dm(2, { role: "assistant", content: [{ type: "toolCall", id: "b", name: "read", arguments: {} }] }),
				dm(3, { role: "toolResult", toolCallId: "b", toolName: "read", content: [] }),
				dm(4, { role: "assistant", content: [{ type: "text", text: "after" }] }),
			],
		});
		expect(items.map(i => i.kind)).toEqual(["tools", "text"]);
		const tools = items[0];
		if (tools?.kind !== "tools") throw new Error("expected tools");
		expect(tools.rows.map(r => r.toolCallId)).toEqual(["a", "b"]);
	});

	test("text between tool calls splits the group", () => {
		const items = buildTranscript({
			messages: [
				dm(0, {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "a", name: "bash", arguments: {} },
						{ type: "text", text: "thinking aloud" },
						{ type: "toolCall", id: "b", name: "bash", arguments: {} },
					],
				}),
			],
		});
		expect(items.map(i => i.kind)).toEqual(["tools", "text", "tools"]);
	});

	test("stopReason error yields an error item with errorMessage", () => {
		const items = buildTranscript({
			messages: [dm(0, { role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "error", errorMessage: "rate limited" })],
		});
		expect(items.map(i => i.kind)).toEqual(["text", "error"]);
		const err = items[1];
		if (err?.kind !== "error") throw new Error("expected error");
		expect(err.message).toBe("rate limited");
	});

	test("other roles become generic dividers with their text", () => {
		const items = buildTranscript({
			messages: [dm(0, { role: "compactionSummary", content: [{ type: "text", text: "Summary of 50 messages" }] })],
		});
		const divider = items[0];
		if (divider?.kind !== "divider") throw new Error("expected divider");
		expect(divider.role).toBe("compactionSummary");
		expect(divider.text).toBe("Summary of 50 messages");
	});

	test("authored skills and collaboration turns show the user's input, not expanded skill instructions", () => {
		const image = { type: "image", mimeType: "image/png", data: "aQ==" };
		const skill = dm(10, { role: "custom", customType: "skill-prompt", attribution: "user", details: { prompt: "/skill:review inspect" }, content: [{ type: "text", text: "expanded skill instructions" }, image] });
		const collab = dm(11, { role: "custom", customType: "collab-prompt", attribution: "user", content: "compare the two results" });
		const [first, second, readonly] = buildTranscript({ messages: [{ ...skill, editKey: "a" }, { ...collab, editKey: "b" }, { ...skill, index: 12 }] });
		expect(first?.kind === "user" && first.message.content).toEqual([{ type: "text", text: "/skill:review inspect" }, image]);
		expect(second?.kind === "user" && second.message.content).toBe("compare the two results");
		expect(readonly?.kind === "divider" && readonly.role).toBe("skill prompt");
	});

	test("hides custom messages with display:false and labels visible custom events by customType", () => {
		const items = buildTranscript({
			messages: [
				dm(0, { role: "custom", customType: "eval-state-context", display: false, content: "<system-reminder>state</system-reminder>" }),
				dm(1, { role: "custom", customType: "mid-run-todo-nudge", display: false, content: "<system-reminder>todo</system-reminder>" }),
				dm(2, { role: "custom", customType: "async-result", display: true, content: "Background job finished" }),
				dm(3, { role: "custom", customType: "irc:incoming", display: true, content: "hello from subagent" }),
				dm(4, { role: "custom", customType: "custom-plugin:notice", display: true, content: "plugin info" }),
				dm(5, { role: "custom", customType: "session-transfer", details: { kind: "arrived", fromCwd: "/old", cwd: "/new" }, content: "All project files moved" }),
			],
		});
		expect(items).toEqual([
			{ kind: "divider", key: "m2", role: "background result", text: "Background job finished" },
			{ kind: "divider", key: "m3", role: "subagent message", text: "hello from subagent" },
			{ kind: "divider", key: "m4", role: "custom plugin notice", text: "plugin info" },
			{ kind: "divider", key: "m5", role: "session transfer", text: "/old → /new" },
		]);
	});

	test("streaming message appends live items and marks the last block streaming", () => {
		const streaming: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "hmm" },
				{ type: "text", text: "so far" },
			],
		};
		const items = buildTranscript({ messages: [], streaming: { messageId: "m1", message: streaming } });
		expect(items.map(i => i.kind)).toEqual(["thinking", "text"]);
		const text = items[1];
		if (text?.kind !== "text") throw new Error("expected text");
		expect(text.streaming).toBe(true);
	});

	test("streaming tool call without result is running", () => {
		const streaming: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "t9", name: "bash", arguments: { command: "sleep 1" } }],
		};
		const items = buildTranscript({ messages: [], streaming: { messageId: "m1", message: streaming } });
		const tools = items[0];
		if (tools?.kind !== "tools") throw new Error("expected tools");
		expect(tools.rows[0]?.status).toBe("running");
	});

	test("paging in a missing call pairs its displayed result and preserves an unrelated live partial", () => {
		const call = (index: number, id: string) => dm(index, { role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path: id } }] });
		const page = [dm(6, { role: "toolResult", toolCallId: "earlier", toolName: "read", content: [{ type: "text", text: "saved output" }] }),
			call(7, "executing"), dm(8, { role: "user", content: "next turn" })];
		const runningTools = [{ toolCallId: "executing", toolName: "read", args: {}, startedAt: 1, partial: "still reading" }];
		for (const messages of [page, [call(5, "earlier"), ...page]]) {
			const [tools, next] = buildTranscript({ messages, runningTools });
			if (tools?.kind !== "tools") throw new Error("missing tools");
			expect(tools.rows.map(row => [row.args, row.status, toolResultText(row)])).toEqual([
				[messages === page ? {} : { path: "earlier" }, "ok", "saved output"], [{ path: "executing" }, "running", "still reading"],
			]);
			expect(next?.kind).toBe("user");
		}
	});

	test("a live call continues a trailing committed tool group before streaming text", () => {
		const [group, text] = buildTranscript({
			messages: [dm(1, { role: "assistant", content: [{ type: "toolCall", id: "first", name: "read", arguments: {} }] })],
			streaming: { messageId: "live", message: { role: "assistant", content: [
				{ type: "toolCall", id: "next", name: "read", arguments: {} }, { type: "text", text: "Next steps" },
			] } },
		});
		if (group?.kind !== "tools") throw new Error("missing tool group");
		expect(group.rows.map(r => [r.toolCallId, r.status])).toEqual([["first", "pending"], ["next", "running"]]);
		expect(text?.kind === "text" && text.streaming).toBe(true);
	});
});
