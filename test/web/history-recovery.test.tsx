import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { render } from "preact";
import { act } from "preact/test-utils";
import type { ClientCommand, SessionSnapshot } from "../../src/shared/protocol.ts";
import { EditOutcomeUnknown, MessageEdit } from "../../web/lib/message-edit.ts";

const image = { type: "image", mimeType: "image/png", data: "aQ==" } as const;
const target = { sessionId: "native", historyToken: "reloaded" };

for (const outcome of ["not_sent", "unknown", "prompt_unknown", "connection_lost", "timeout"] as const) {
	test(`${outcome}: only a confirmed unsent edit can move to the reviewed composer`, async () => {
		const browser = new Window();
		const saved = new Map<string, PropertyDescriptor | undefined>();
		for (const [key, value] of Object.entries({ window: browser, localStorage: browser.localStorage })) {
			saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
			Object.defineProperty(globalThis, key, { configurable: true, value });
		}
		// The store and both components initialize the singleton from browser preferences on import.
		const { App, app, CmdError } = await import("../../web/lib/store.ts");
		const original = { ...app };
		const root = browser.document.createElement("div") as unknown as HTMLElement;
		try {
			saved.set("document", Object.getOwnPropertyDescriptor(globalThis, "document"));
			Object.defineProperty(globalThis, "document", { configurable: true, value: browser.document });
			const { HistoryRecovery } = await import("../../web/components/history-recovery.tsx");
			const { Composer } = await import("../../web/components/composer.tsx");
			Object.assign(app, new App());
			app.currentId = "room";
			app.conn = "open";
			const calls: ClientCommand[] = [];
			let reload = Promise.withResolvers<unknown>();
			app.cmd = async cmd => {
				calls.push(cmd);
				if (cmd.type === "edit_message") return { entryId: "entry", text: "original", images: [image] };
				if (cmd.type === "resend_message") {
					if (outcome === "unknown") throw new EditOutcomeUnknown("connection lost after dispatch");
					return { status: "not_sent", reason: "native prompt rejected" };
				}
				if (cmd.type === "reload_history") return reload.promise;
				if (cmd.type === "prompt" && outcome !== "not_sent") throw new CmdError("no admission acknowledgement", outcome);
			};
			const warnings: string[] = [];
			app.toast = (_, message) => warnings.push(message);
			const install = (historyToken: string, ompSessionId = "native") => {
				const snapshot: SessionSnapshot = {
					summary: { id: "room", ompSessionId, historyToken, title: "", cwd: "/", status: "idle", createdAt: 0, lastActivityAt: 0, pendingUi: 0, queued: 0 },
					state: { sessionId: ompSessionId, isCompacting: false, isStreaming: false },
					messages: historyToken === "original" ? [{ index: 1, editKey: "proof", message: { role: "user", content: "original" } }] : [],
					hasMore: false, streaming: null, runningTools: [], pendingUi: [], subagents: [], canvas: null, commands: [],
				};
				app["handleFrame"]({ t: "snapshot", sessionId: "room", snapshot });
			};
			install("original");
			const edit = new MessageEdit(app, "room", "native", "original", 1, "proof");
			app.messageEdits.set("room", edit);
			await edit.load();
			edit.text = "  /restart\n";
			await edit.send();
			const draw = async () => {
				await act(() => render(<>
					{app.messageEdits.has("room") && <HistoryRecovery id="room" mode="reload" />}
					<Composer snapshot={app.snapshot!} />
				</>, root));
			};
			const move = () => [...root.querySelectorAll("button")].find(b => b.textContent === "Move edit to input");
			install("reloaded"); // A spontaneous refresh alone is never authorization.
			await draw();
			expect(move()).toBeUndefined();
			await act(() => root.querySelector<HTMLButtonElement>(".reload-history")!.click());
			await act(async () => { reload.resolve(target); await reload.promise; });
			await draw();
			expect(move()).toBeUndefined(); // ACK arrived but the new snapshot is still outstanding.
			install("reloaded");
			await draw();
			if (outcome === "unknown") {
				expect(move()).toBeUndefined();
				expect(edit.message).toContain("may already have been sent");
				expect(edit.message).not.toContain("not sent");
				return;
			}
			expect(edit.message).toContain("Tree navigation completed, but your edit was not sent");
			const stale = move()!;
			const draft = app.draftFor("room");
			app.currentId = "other";
			stale.click();
			app.currentId = "room";
			install("reloaded", "another-native");
			stale.click();
			install("another-token");
			stale.click();
			expect(draft.text).toBe("");
			await draw();
			expect(move()).toBeUndefined();
			for (const wrong of [{ ...target, sessionId: "another-native" }, { ...target, historyToken: "original" }]) {
				reload = Promise.withResolvers<unknown>();
				await act(() => root.querySelector<HTMLButtonElement>(".reload-history")!.click());
				await act(async () => { reload.resolve(wrong); await reload.promise; });
				install(wrong.historyToken, wrong.sessionId);
				await draw();
				expect(move()).toBeUndefined(); // Even a matching ACK/snapshot pair must belong to this edit, not the original path.
			}

			reload = Promise.withResolvers<unknown>();
			await act(() => root.querySelector<HTMLButtonElement>(".reload-history")!.click());
			app["handleFrame"]({ t: "event", sessionId: "room", event: { kind: "history" } });
			install("reloaded");
			await draw();
			expect(move()).toBeUndefined(); // Snapshot before ACK.
			app.anchorFetch = app.snapshot;
			await act(async () => { reload.resolve(target); await reload.promise; });
			await draw();
			expect(move()).toBeUndefined(); // Still showing a preview.
			app.anchorFetch = null;
			await draw();
			draft.text = "  ";
			move()!.click();
			expect(draft.text).toBe("  ");
			draft.text = "";
			draft.pendingImages = 1;
			move()!.click();
			expect(warnings).toHaveLength(2);
			draft.pendingImages = 0;
			move()!.click();
			await draw();
			expect(app.messageEdits.has("room")).toBe(false);
			expect(draft.text).toBe(edit.text);
			expect(draft.images).toEqual([image]);
			const input = root.querySelector<HTMLTextAreaElement>(".composer-input")!;
			const send = root.querySelector<HTMLButtonElement>(".btn-send")!;
			expect(send.disabled).toBe(true);
			input.dispatchEvent(new browser.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as KeyboardEvent);
			input.value = "  corrected text\n";
			await act(() => { input.dispatchEvent(new browser.Event("input", { bubbles: true }) as unknown as Event); });
			install("replaced");
			await draw();
			expect(send.disabled).toBe(true);
			expect(calls.filter(c => c.type !== "reload_history").map(c => c.type)).toEqual(["edit_message", "resend_message"]);
			install("reloaded");
			await draw();
			await act(() => { send.click(); send.click(); });
			expect(calls.filter(c => c.type !== "reload_history").slice(2)).toEqual([{ type: "prompt", expectedSessionId: "native", expectedHistoryToken: "reloaded", text: "  corrected text\n", images: [image] }]);
			if (outcome !== "not_sent") {
				await draw();
				const copy = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Unconfirmed message"]')!;
				expect(copy.readOnly).toBe(true);
				expect(copy.value).toBe("  corrected text\n");
				expect(draft.uncertainEdit?.images).toEqual([image]);
				expect(input.value).toBe("");
				send.click();
				expect(calls.filter(c => c.type === "prompt")).toHaveLength(1);
			}
		} finally {
			render(null, root);
			Reflect.deleteProperty(app, "cmd");
			Reflect.deleteProperty(app, "toast");
			Object.assign(app, original);
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
			await browser.happyDOM.close();
		}
	});
}
