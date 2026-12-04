import { expect, test } from "bun:test";
import type { ClientCommand, DisplayMessage } from "../../src/shared/protocol.ts";
import { EditOutcomeUnknown, historyRecoveryFor, MessageEdit } from "../../web/lib/message-edit.ts";

const image = { type: "image", mimeType: "image/png", data: "aQ==" } as const;
const original = { entryId: "entry", text: "first\r\nline\r  ", images: [image] };

function openEdit(read: Promise<unknown> = Promise.resolve(original)) {
	const row: DisplayMessage = { index: 42, editKey: "proof", message: { role: "user", content: "display preview" } };
	const snapshot: NonNullable<ConstructorParameters<typeof MessageEdit>[0]["snapshot"]> = { messages: [row], pendingUi: [], summary: { status: "idle", queued: 0 } };
	const calls: { workspaceId: string | null; command: ClientCommand }[] = [];
	const resend = Promise.withResolvers<unknown>();
	const owner = {
		messageEdits: new Map<string, MessageEdit>(), snapshot, touch() {},
		currentId: "room",
		token: "original-path",
		isDisplayedSession(room: string, id?: string, token?: string) { return room === "room" && id === "original-native" && token === this.token; },
		cmd: async (command: ClientCommand, workspaceId: string | null = null) => {
			calls.push({ workspaceId, command });
			return command.type === "edit_message" ? read : resend.promise;
		},
	};
	const edit = new MessageEdit(owner, "room", "original-native", "original-path", row.index, row.editKey!);
	owner.messageEdits.set("room", edit);
	return { edit, calls, owner, resend };
}

test("cancelling a pending lookup cannot open the editor again or send a command to history", async () => {
	const read = Promise.withResolvers<unknown>();
	const { edit, calls, owner } = openEdit(read.promise);
	const loaded = edit.load();
	edit.close();
	read.resolve(original);
	await loaded;
	await edit.send();
	expect(owner.messageEdits.has("room")).toBe(false);
	expect(calls).toEqual([{ workspaceId: "room", command: { type: "edit_message", sourceSessionId: "original-native", sourceHistoryToken: "original-path", index: 42, editKey: "proof" } }]);
});

test("unchanged sends use the original bytes, once, even if the source disappears before the ack", async () => {
	const { edit, owner, calls, resend } = openEdit();
	await edit.load();
	expect(edit.text).toBe("first\nline\n  ");
	expect(edit.source?.images).toEqual([image]);
	const sent = edit.send();
	owner.snapshot.messages = [];
	edit.close();
	await edit.send();
	expect(owner.messageEdits.get("room")).toBe(edit);
	expect(calls.slice(1)).toEqual([{ workspaceId: "room", command: { type: "resend_message", sourceSessionId: "original-native", sourceHistoryToken: "original-path", entryId: "entry", text: original.text } }]);
	resend.resolve({ status: "sent" });
	await sent;
	expect(owner.messageEdits.has("room")).toBe(false);
});

test("running turns still allow editing, but only a nonblank input or attachment can send once idle", async () => {
	const { edit, owner, calls, resend } = openEdit(Promise.resolve({ ...original, images: [] }));
	resend.resolve({ status: "sent" });
	owner.snapshot.summary.status = "running";
	await edit.load();
	expect(edit.phase).toBe("editing");
	edit.text = "edited while running";
	await edit.send();
	owner.snapshot.summary.status = "idle";
	edit.text = " \n\t";
	await edit.send();
	expect(calls.map(call => call.command.type)).toEqual(["edit_message"]);
	edit.text = "ready\n";
	await edit.send();
	expect(calls[1]?.command).toMatchObject({ type: "resend_message", text: "ready\n" });
});

test("an old editor cannot send after its index is reused by a different message", async () => {
	const { edit, owner, calls } = openEdit();
	await edit.load();
	edit.text = "keep me";
	owner.snapshot.messages = [{ index: 42, editKey: "other proof", message: { role: "user", content: "display preview" } }];
	await edit.send();
	expect(calls.map(call => call.command.type)).toEqual(["edit_message"]);
	expect(edit.text).toBe("keep me");
});

test("a matching row in another path cannot receive a delayed lookup or a stale edit", async () => {
	const read = Promise.withResolvers<unknown>();
	const opening = openEdit(read.promise);
	const loading = opening.edit.load();
	opening.owner.token = "replacement-path";
	read.resolve(original);
	await loading;
	expect(opening.edit.phase).toBe("load_error");
	expect(opening.edit.source).toBeUndefined();

	const { owner, edit, calls } = openEdit();
	await edit.load();
	edit.text = "keep my changes";
	owner.token = "replacement-path";
	await edit.send();
	expect(calls.map(c => c.command.type)).toEqual(["edit_message"]);
	expect(edit.text).toBe("keep my changes");
});

test("a cancelled tree hook leaves the same editor available without automatically resending", async () => {
	const { owner, edit, calls, resend } = openEdit();
	await edit.load();
	edit.text = "my draft";
	const sending = edit.send();
	resend.resolve({ status: "cancelled" });
	await sending;
	expect(edit.phase).toBe("editing");
	expect(edit.atSource).toBe(true);
	expect(owner.messageEdits.get("room")?.text).toBe("my draft");
	expect(calls.map(c => c.command.type)).toEqual(["edit_message", "resend_message"]);
});

for (const phase of ["not_sent", "unknown"] as const) {
	test(`a ${phase} outcome after tree navigation keeps the edited text available without offering a second send`, async () => {
		const { edit, owner, calls, resend } = openEdit();
		await edit.load();
		edit.text = "  new body\n";
		const sending = edit.send();
		if (phase === "not_sent") resend.resolve({ status: "not_sent", reason: "native prompt rejected" });
		else resend.reject(new EditOutcomeUnknown("socket closed"));
		await sending;
		await edit.send();
		expect(edit.phase).toBe(phase);
		expect(owner.messageEdits.get("room")?.text).toBe("  new body\n");
		expect(calls.slice(1).map(call => call.command)).toEqual([{ type: "resend_message", sourceSessionId: "original-native", sourceHistoryToken: "original-path", entryId: "entry", text: "  new body\n" }]);
	});
}

test("recovery waits for the edited send, then follows the native session even after the editor closes", async () => {
	const { edit, owner, resend } = openEdit();
	const recovery = (server?: "reload" | "resume") => historyRecoveryFor(server, owner.messageEdits.get("room"));
	await edit.load();
	const sending = edit.send();
	expect(recovery("reload")).toBeUndefined(); // Navigation may still be waiting for an extension hook.
	resend.reject(new EditOutcomeUnknown("socket closed"));
	await sending;
	expect(recovery()).toBe("reload"); // No server summary yet; inspect, never resend.
	expect(recovery("resume")).toBe("resume"); // Only a legacy workspace can require this server-directed recovery.
	edit.close();
	expect(recovery("resume")).toBe("resume");
	expect(recovery("reload")).toBe("reload");
	expect(recovery()).toBeUndefined();
});
