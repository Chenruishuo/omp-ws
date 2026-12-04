import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeishuBridge, buildUiResponse } from "../../src/feishu/bridge.ts";
import { formValueToUiData, parseSimpleForm } from "../../src/feishu/form-html.ts";
import { WorkspaceError } from "../../src/server/hub-types.ts";
import type { UiRequest } from "../../src/shared/protocol.ts";
import { FakeClock, FakeHub, FakeSession, FakeTransport, settle } from "./fakes.ts";

const RADIO_FORM =
	'<form><p>Continue?</p><label><input type="radio" name="continue" value="yes" checked> Yes</label><label><input type="radio" name="continue" value="no"> No</label></form>';

describe("simple form parsing", () => {
	test("radio form from the omp ask tool", () => {
		const parsed = parseSimpleForm(RADIO_FORM);
		expect(parsed).not.toBeNull();
		expect(parsed!.fields).toEqual([
			{ kind: "radio", name: "continue", options: [{ value: "yes", label: "Yes" }, { value: "no", label: "No" }], initial: "yes" },
		]);
		expect(parsed!.items[0]).toEqual({ kind: "text", text: "Continue?" });
	});

	test("checkbox group, select, textarea, number and hidden inputs", () => {
		const parsed = parseSimpleForm(
			'<form><p>Pick features</p>' +
				'<label><input type="checkbox" name="feat" value="auth" checked> Auth</label>' +
				'<label><input type="checkbox" name="feat" value="search"> Search</label>' +
				'<select name="db"><option value="pg" selected>Postgres</option><option value="sqlite">SQLite</option></select>' +
				'<textarea name="notes">prefill</textarea>' +
				'<input type="number" name="count" value="3">' +
				'<input type="hidden" name="token" value="abc">' +
				"</form>",
		);
		expect(parsed).not.toBeNull();
		const byName = Object.fromEntries(parsed!.fields.map((f) => [f.name, f]));
		expect(byName.feat).toEqual({
			kind: "checkbox",
			name: "feat",
			options: [{ value: "auth", label: "Auth" }, { value: "search", label: "Search" }],
			checked: ["auth"],
		});
		expect(byName.db).toEqual({
			kind: "select",
			name: "db",
			multiple: false,
			options: [{ value: "pg", label: "Postgres" }, { value: "sqlite", label: "SQLite" }],
			initial: ["pg"],
		});
		expect(byName.notes).toEqual({ kind: "text", name: "notes", inputType: "textarea", initial: "prefill", label: undefined });
		expect(byName.count).toMatchObject({ kind: "text", inputType: "number" });
		expect(byName.token).toEqual({ kind: "hidden", name: "token", value: "abc" });
	});

	test("unsupported controls make the form non-simple", () => {
		expect(parseSimpleForm('<form><input type="date" name="when"></form>')).toBeNull();
		expect(parseSimpleForm('<form><input type="file" name="f"></form>')).toBeNull();
		expect(parseSimpleForm("<form><p>no fields</p></form>")).toBeNull();
	});

	test("entities are decoded", () => {
		const parsed = parseSimpleForm('<form><p>A &amp; B?</p><input type="text" name="q" value="x &lt; y"></form>');
		expect(parsed!.items[0]).toEqual({ kind: "text", text: "A & B?" });
		expect(parsed!.fields[0]).toMatchObject({ initial: "x < y" });
	});
});

describe("form submit -> ui_response data", () => {
	test("radio / selects / numbers / hidden follow the omp form data rules", () => {
		const parsed = parseSimpleForm(
			'<form><label><input type="radio" name="r" value="a"> A</label><label><input type="radio" name="r" value="b"> B</label>' +
				'<label><input type="checkbox" name="c" value="x"> X</label><label><input type="checkbox" name="c" value="y"> Y</label>' +
				'<label><input type="checkbox" name="lone" value="ok"> OK</label>' +
				'<input type="text" name="t"><input type="number" name="n">' +
				'<input type="hidden" name="h" value="H"></form>',
		)!;
		const data = formValueToUiData(parsed.fields, { r: "b", c: ["x", "y", "x"], lone: [], t: "hello", n: "42" });
		expect(data).toEqual({ r: "b", c: ["x", "y"], t: "hello", n: 42, h: "H" });
		// Unset radio and lone checkbox are omitted; empty text stays empty.
		const empty = formValueToUiData(parsed.fields, { t: "" });
		expect(empty).toEqual({ c: [], t: "", h: "H" });
	});
});

describe("buildUiResponse", () => {
	const confirm: UiRequest = { id: "u1", method: "confirm", title: "Sure?" };
	const select: UiRequest = { id: "u2", method: "select", title: "Pick", options: ["Alpha", "Beta", "Gamma"] };
	const form: UiRequest = { id: "u3", method: "form", html: RADIO_FORM };

	test("confirm buttons", () => {
		expect(buildUiResponse(confirm, { a: "ui", ui: "u1", kind: "confirm", v: 1 }, undefined)).toEqual({ id: "u1", confirmed: true });
		expect(buildUiResponse(confirm, { a: "ui", ui: "u1", kind: "confirm", v: 0 }, undefined)).toEqual({ id: "u1", confirmed: false });
	});

	test("select buttons and select form", () => {
		expect(buildUiResponse(select, { a: "ui", ui: "u2", kind: "select", v: 1 }, undefined)).toEqual({ id: "u2", value: "Beta" });
		expect(buildUiResponse(select, { a: "ui", ui: "u2", kind: "select_form" }, { choice: "2" })).toEqual({ id: "u2", value: "Gamma" });
		expect(buildUiResponse(select, { a: "ui", ui: "u2", kind: "select", v: 9 }, undefined)).toBeNull();
	});

	test("form submit and cancel", () => {
		expect(buildUiResponse(form, { a: "ui", ui: "u3", kind: "form" }, { continue: "no" })).toEqual({ id: "u3", data: { continue: "no" } });
		expect(buildUiResponse(form, { a: "ui", ui: "u3", kind: "cancel" }, undefined)).toEqual({ id: "u3", cancelled: true });
	});
});

describe("pending UI through the bridge", () => {
	interface Setup {
		hub: FakeHub;
		transport: FakeTransport;
		clock: FakeClock;
		session: FakeSession;
	}

	async function linkedSetup(): Promise<Setup> {
		const stateDir = await mkdtemp(join(tmpdir(), "omp-ws-form-"));
		const hub = new FakeHub();
		const session = hub.add(new FakeSession("s1", { title: "demo" }));
		const transport = new FakeTransport();
		const clock = new FakeClock();
		const bridge = new FeishuBridge(hub, transport, { stateDir, log: () => {}, clock });
		await bridge.start();
		const notice = await hub.commands.get("link")!(session, "", { kind: "web" });
		const code = /\/link ([A-Z0-9]{6})/.exec(notice)![1]!;
		await transport.text("oc_1", `/link ${code}`);
		return { hub, transport, clock, session };
	}

	test("confirm request renders buttons; the answer becomes a ui_response", async () => {
		const s = await linkedSetup();
		s.session.emit({ kind: "ui_pending", pendingUi: [{ id: "ui_1", method: "confirm", title: "Run dangerous bash?" }] });
		await settle();
		const cardJson = JSON.stringify(s.transport.lastCard());
		expect(cardJson).toContain("Run dangerous bash?");
		expect(cardJson).toContain("Confirm");

		const reply = await s.transport.cardAction({ chatId: "oc_1", messageId: "om_1", value: { a: "ui", ui: "ui_1", kind: "confirm", v: 1 } });
		expect(reply?.toast?.type).toBe("success");
		const call = s.session.commands.find((c) => c.cmd.type === "ui_response");
		expect(call?.cmd).toEqual({ type: "ui_response", response: { id: "ui_1", confirmed: true } });
		expect(call?.origin).toMatchObject({ kind: "feishu", chatId: "oc_1" });
	});

	test("simple form request renders a form container; submit sends data", async () => {
		const s = await linkedSetup();
		s.session.emit({ kind: "ui_pending", pendingUi: [{ id: "ui_2", method: "form", html: RADIO_FORM }] });
		await settle();
		const cardJson = JSON.stringify(s.transport.lastCard());
		expect(cardJson).toContain('"tag":"form"');

		await s.transport.cardAction({ chatId: "oc_1", value: { a: "ui", ui: "ui_2", kind: "form" }, formValue: { continue: "yes" } });
		const call = s.session.commands.find((c) => c.cmd.type === "ui_response");
		expect(call?.cmd).toEqual({ type: "ui_response", response: { id: "ui_2", data: { continue: "yes" } } });
	});

	test("non-representable requests point to the web workspace", async () => {
		const s = await linkedSetup();
		s.session.emit({ kind: "ui_pending", pendingUi: [{ id: "ui_3", method: "editor", title: "Edit config" }] });
		await settle();
		expect(JSON.stringify(s.transport.lastCard())).toContain("answer in the web workspace");
	});

	test("ui_already_answered updates the card gracefully", async () => {
		const s = await linkedSetup();
		s.session.emit({ kind: "ui_pending", pendingUi: [{ id: "ui_4", method: "confirm", title: "Go?" }] });
		await settle();
		s.session.commandError = new WorkspaceError("already answered", "ui_already_answered");
		const reply = await s.transport.cardAction({ chatId: "oc_1", value: { a: "ui", ui: "ui_4", kind: "confirm", v: 1 } });
		expect(reply?.toast?.type).toBe("warning");
		expect(reply?.toast?.content).toContain("Already answered");
		s.clock.advance(500);
		await settle();
		expect(JSON.stringify(s.transport.lastCard())).toContain("Answered in another client");
	});

	test("abort button aborts the session", async () => {
		const s = await linkedSetup();
		s.session.emit({ kind: "message", message: { index: 0, message: { role: "user", content: "work", attribution: "user" } } });
		await settle();
		s.session.emit({ kind: "history" }); // another client's local command refreshed the transcript, not the turn
		const reply = await s.transport.cardAction({ chatId: "oc_1", messageId: s.transport.sentCards[0]!.messageId, value: { a: "abort" } });
		expect(reply?.toast?.content).toContain("Abort");
		expect(s.session.commands.some((c) => c.cmd.type === "abort")).toBe(true);
	});

	test("actions from unlinked chats get a warning toast", async () => {
		const s = await linkedSetup();
		const reply = await s.transport.cardAction({ chatId: "oc_other", value: { a: "abort" } });
		expect(reply?.toast?.type).toBe("warning");
	});
});
