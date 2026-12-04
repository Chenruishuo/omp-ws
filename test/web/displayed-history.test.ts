import { expect, test } from "bun:test";
import type { DisplayMessage, SessionSnapshot } from "../../src/shared/protocol.ts";
import { DisplayedHistory } from "../../web/lib/displayed-history.ts";

const row = (index: number, content: string): DisplayMessage => ({ index, message: { role: "user", content } });
function snapshot(): SessionSnapshot {
	return {
		summary: { id: "room", ompSessionId: "native", historyToken: "path", title: "", cwd: "/", status: "idle", createdAt: 0, lastActivityAt: 0, pendingUi: 0, queued: 0 },
		state: { sessionId: "native", isCompacting: false, isStreaming: false },
		messages: [row(2, "selected row")], hasMore: true, streaming: null, runningTools: [], pendingUi: [], subagents: [], canvas: null, commands: [],
	};
}

test("a new summary or native state cannot relabel old rows; only a matching snapshot can own them", () => {
	const snap = snapshot();
	const displayed = new DisplayedHistory(snap);
	snap.messages.push(row(3, "ordinary append"));
	expect(displayed.owns(snap)).toBe(true);
	snap.state!.sessionId = "other";
	expect(displayed.owns(snap)).toBe(false);
	snap.state!.sessionId = "native";
	snap.summary = { ...snap.summary, historyToken: "moved" };
	expect(displayed.owns(snap)).toBe(false);
	const fresh = { ...snap, messages: [row(2, "other path")] };
	expect(new DisplayedHistory(fresh).owns(snap)).toBe(false);
	expect(new DisplayedHistory(fresh).owns(fresh)).toBe(true);
});

test("a delayed older page cannot insert a sibling's rows or replace pagination on the new path", async () => {
	const snap = snapshot();
	const displayed = new DisplayedHistory(snap);
	const page = Promise.withResolvers<unknown>();
	const app = { historyOf: (s: SessionSnapshot | null) => displayed.owns(s) ? displayed : null, cmd: () => page.promise, touch() {} };
	const loading = displayed.loadOlder(app);
	snap.summary = { ...snap.summary, historyToken: "other-path" }; // summary precedes the replacement snapshot
	page.resolve({ messages: [row(0, "old sibling")], hasMore: false });
	expect(await loading).toBe(false);
	expect(snap.messages).toEqual([row(2, "selected row")]);
	expect(snap.hasMore).toBe(true);
});

test("appends during pagination preserve both the older page and the newly received turn", async () => {
	const snap = snapshot();
	const displayed = new DisplayedHistory(snap);
	const page = Promise.withResolvers<unknown>();
	const app = { historyOf: (s: SessionSnapshot | null) => displayed.owns(s) ? displayed : null, cmd: () => page.promise, touch() {} };
	const loading = displayed.loadOlder(app);
	snap.messages.push(row(3, "live"));
	page.resolve({ messages: [row(1, "earlier")], hasMore: false });
	expect(await loading).toBe(true);
	expect(snap.messages).toEqual([row(1, "earlier"), row(2, "selected row"), row(3, "live")]);
	expect(snap.hasMore).toBe(false);
});
