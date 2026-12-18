import { expect, test } from "bun:test";
import type { AgentMessage } from "../../src/shared/protocol.ts";
import { displayMessage, NativeHistory } from "../../src/server/native-history.ts";

const rows = (messages: AgentMessage[]) => messages.map((m, index) => displayMessage(m, index));
const text = (text: string) => ({ type: "text" as const, text });
const digest = (s: string) => Bun.hash.wyhash(s, 0n).toString(16);
const seed = { role: "user", content: "keep", timestamp: 1 };
const target = { role: "user", content: "replace", timestamp: 10 };
const done = { role: "assistant", stopReason: "stop", timestamp: 2, content: [{ type: "thinking", thinking: "hidden" }, text("alpha and beta")] };
const delta = (ops: object[]) => ({ type: "custom", customType: "shake-delta-v1", data: { at: 8, ops } });
const message = (message: AgentMessage) => ({ type: "message", message });
const history = (entries: object[], leaf: number) => new NativeHistory({
	entries: entries.map((e, i) => ({ ...e, id: `e${i + 1}`, parentId: i ? `e${i}` : null })), leafId: `e${leaf}`,
});

function check(entries: object[], source: AgentMessage[], restored: AgentMessage[], leaf = entries.length) {
	const branch = [...entries, message(target)];
	return history(branch, leaf).verifyNavigationFrom(history(branch, branch.length), `e${branch.length}`, rows([...source, target]), source.length, rows(restored));
}

test("Shake replays text regions right to left, then strips thinking, without relaxing assistant or notice text checks", () => {
	const note = { role: "custom", customType: "async-result", attribution: "agent", content: "large result", timestamp: 4 };
	const { role: _, ...fields } = note;
	const op = { kind: "prose", level: "compact", replacementTokens: 1, tokens: 2, entryId: "e2", blockIndex: 1 };
	const entries = [message(seed), message(done), { ...fields, type: "custom_message", timestamp: new Date(4).toISOString() }, delta([
		{ kind: "thinking", entryId: "e2" },
		{ ...op, start: 0, end: 5, digest: digest("alpha"), replacement: "A" },
		{ ...op, start: 10, end: 14, digest: digest("beta"), replacement: "B" },
		{ ...op, kind: "block", entryId: "e3", blockIndex: -1, start: 0, end: 12, digest: digest(note.content), replacement: "[shaken]" },
	])];
	const source = [seed, done, note];
	const reply = { ...done, content: [text("A and B")] };
	const shortened = { ...note, content: "[shaken]" };
	expect(check(entries, source, [seed, reply, shortened])).toBe(true);
	for (const changed of [[seed, { ...reply, content: [text("wrong")] }, shortened], [seed, shortened], [seed, reply, { ...shortened, content: "not the replacement" }]]) {
		expect(() => check(entries, source, changed)).toThrow(/unambiguous/);
	}
});

test("a collapsed exchange must match both original call and tool result", () => {
	const call = { type: "toolCall", id: "job", name: "read", arguments: { path: "large" } };
	const request = { role: "assistant", stopReason: "toolUse", content: [call], timestamp: 2 };
	const result = { role: "toolResult", toolCallId: "job", toolName: "read", isError: false, content: [text("long")], timestamp: 3 };
	const op = { kind: "toolExchange", level: "collapse", entryId: "e3", assistantId: "e2", toolCallId: "job", toolName: "read", callTokens: 50, replacementTokens: 1, replacement: "[shaken — recover: local://7.log (region 1)]" };
	const entries = [message(seed), message(request), message(result), delta([op])];
	const source = [seed, request, result];
	const stub = { ...request, content: [{ ...call, arguments: {} }] };
	const note = { ...result, collapsedStub: true, content: [text("[collapsed 1 tool call (read) — recover: local://7.log]")] };
	expect(check(entries, source, [seed, stub, note])).toBe(true);
	expect(() => check(entries, source, [seed, request, note])).toThrow();
	expect(() => check(entries, source, [seed, stub, { ...note, toolCallId: "wrong" }])).toThrow();
	expect(() => check([...entries.slice(0, 3), delta([{ ...op, assistantId: "e1" }])], source, [seed, stub, note])).toThrow();
});

test("Shake applies successive passes to their own input and preserves images unless explicitly removed", () => {
	const image = { type: "image", mimeType: "image/png", data: "aQ==" };
	const tool = { role: "toolResult", toolCallId: "r", toolName: "read", content: [text("one"), image], timestamp: 2 };
	const op = { kind: "toolResult", level: "compact", entryId: "e2", toolCallId: "r", replacementTokens: 1 };
	const entries = [message(seed), message(tool), delta([{ ...op, digest: digest("one"), replacement: "two" }]),
		delta([{ ...op, level: "elide", digest: digest("two"), replacement: "three" }])];
	const source = [seed, tool];
	const shorter = { ...tool, content: [text("three")] };
	expect(check(entries, source, [seed, { ...shorter, content: [...shorter.content, image] }])).toBe(true);
	expect(() => check(entries, source, [seed, shorter])).toThrow();
	expect(check([...entries, delta([{ kind: "images", entryId: "e2" }])], source, [seed, shorter])).toBe(true);
});

test("a truncated persisted tool result must match its alternate digest", () => {
	const persisted = "prefix\n\n[Session persistence truncated large content]";
	const tool = { role: "toolResult", toolCallId: "r", toolName: "read", content: [text(persisted)] };
	const op = { kind: "toolResult", level: "elide", entryId: "e2", toolCallId: "r", replacementTokens: 1,
		digest: digest("prefix and more"), persistedDigest: digest(persisted), replacement: "short" };
	const restored = [seed, { ...tool, content: [text("short")] }];
	expect(check([message(seed), message(tool), delta([op])], [seed, tool], restored)).toBe(true);
	expect(() => check([message(seed), message(tool), delta([{ ...op, persistedDigest: "bad" }])], [seed, tool], restored)).toThrow();
});

test("removed images may shift a text span, but a second matching candidate is ambiguous", () => {
	const picture = { type: "image", mimeType: "image/png", data: "aQ==" };
	const note = { type: "custom_message", customType: "async-result", content: [picture, picture, text("move me")] };
	const edits = delta([{ kind: "images", entryId: "e2" }, { kind: "block", entryId: "e2", blockIndex: 2, level: "elide",
		start: 0, end: 7, tokens: 2, digest: digest("move me"), replacement: "short", replacementTokens: 1 }]);
	const short = { role: "custom", customType: note.customType, content: [text("short")] };
	expect(check([message(seed), note, edits], [seed, { ...note, role: "custom" }], [seed, short])).toBe(true);
	const duplicate = { ...note, content: [...note.content, text("move me")] };
	expect(() => check([message(seed), duplicate, edits], [seed, { ...duplicate, role: "custom" }], [seed, { ...short, content: [text("short"), text("move me")] }])).toThrow();
});

test("a request can rewind over its hidden image prelude but not an unrelated notice or another turn", () => {
	const prelude = { type: "custom_message", display: false, customType: "image-attachment", attribution: "user", content: "source" };
	const source = [seed, done, { ...prelude, role: "custom" }];
	const entries = [message(seed), message(done), prelude, { type: "model_preset" }];
	expect(check(entries, source, [seed, done], 2)).toBe(true);
	expect(() => check(entries, source, [seed], 1)).toThrow();
	expect(() => check([...entries.slice(0, 2), { ...prelude, customType: "async-result" }], source, [seed, done], 2)).toThrow();
	expect(() => check(entries, source, source, 2)).toThrow();
});

test("an empty first-kept boundary cannot admit entries superseded by a summary", () => {
	const summary = { role: "compactionSummary", summary: "first" };
	const entries = [message(seed), { type: "compaction", summary: "first", firstKeptEntryId: "" }, message(done),
		message({ role: "assistant", stopReason: "aborted", content: [] })];
	const source = [summary, done, { role: "assistant", stopReason: "aborted", content: [] }];
	expect(check(entries, source, [summary, done])).toBe(true);
	expect(() => check(entries, source, [summary, seed, done])).toThrow();
});
