// An edit belongs to a workspace, not to its bubble: tree navigation can remove the row from view.
import type { DisplayMessage, MessageEditSource, SessionSnapshot } from "../../src/shared/protocol.ts";
import { isRecord } from "../../src/shared/messages.ts";
import type { App } from "./store.ts";

type EditSnapshot = Pick<SessionSnapshot, "messages" | "pendingUi"> & { summary: Pick<SessionSnapshot["summary"], "status" | "queued"> };
type Owner = Pick<App, "cmd" | "touch" | "isDisplayedSession" | "messageEdits" | "currentId"> & { snapshot: EditSnapshot | null };
type Phase = "loading" | "load_error" | "editing" | "sending" | "not_sent" | "unknown";
type Recovery = SessionSnapshot["summary"]["historyRecovery"];

/** Wait for the edited send to settle before offering read-only history recovery. */
export function historyRecoveryFor(requested: Recovery, edit?: MessageEdit): Recovery {
	if (edit?.phase === "sending") return undefined;
	return requested ?? (edit?.needsHistoryReview ? "reload" : undefined);
}

/** An edited send was dispatched, but neither success nor failure was confirmed. */
export class EditOutcomeUnknown extends Error {
	constructor(detail: string) {
		super(`Delivery is unknown: ${detail}. The edit may already have been sent. Do not resend. Reload history to inspect this conversation.`);
	}
}

export class MessageEdit {
	phase: Phase = "loading";
	message = "";
	text = "";
	source?: MessageEditSource;
	private originalInput = "";

	constructor(private app: Owner, readonly workspaceId: string, readonly sourceSessionId: string, readonly sourceHistoryToken: string, readonly index: number, readonly editKey: string) {}

	matches(row: DisplayMessage): boolean {
		return row.index === this.index && row.editKey === this.editKey;
	}

	get atSource(): boolean {
		return this.app.isDisplayedSession(this.workspaceId, this.sourceSessionId, this.sourceHistoryToken) && !!this.app.snapshot?.messages.some(row => this.matches(row));
	}

	get needsHistoryReview(): boolean {
		return this.phase === "unknown" || this.phase === "not_sent";
	}

	get waitReason(): string {
		const snap = this.app.snapshot;
		if (snap?.pendingUi.length || snap?.summary.status === "waiting") return "Answer the pending omp request before sending.";
		if (snap?.summary.status === "running" || snap?.summary.queued) return "Wait for the current turn and queued input to finish before sending.";
		return "";
	}

	get hasInput(): boolean {
		return !!this.source?.images.length || /\S/.test(this.text);
	}

	private get owned(): boolean {
		return this.app.messageEdits.get(this.workspaceId) === this;
	}

	close(): void {
		if (!this.owned || this.phase === "sending") return;
		this.app.messageEdits.delete(this.workspaceId);
		this.app.touch();
	}

	async load(): Promise<void> {
		try {
			const { sourceSessionId, sourceHistoryToken, index, editKey } = this;
			const result = await this.app.cmd({ type: "edit_message", sourceSessionId, sourceHistoryToken, index, editKey }, this.workspaceId);
			if (!this.owned) return; // Cancelled while loading.
			if (this.app.currentId === this.workspaceId && !this.atSource) throw new Error("The displayed history changed while opening the edit. Nothing was sent.");
			if (!isRecord(result) || typeof result.entryId !== "string" || !result.entryId || typeof result.text !== "string" || !Array.isArray(result.images)
				|| !result.images.every(img => isRecord(img) && img.type === "image" && typeof img.mimeType === "string" && typeof img.data === "string")) {
				throw new Error("The server did not return the original message.");
			}
			this.source = { entryId: result.entryId, text: result.text, images: result.images };
			// HTML textareas normalize CR/CRLF to LF. An untouched (or undone) edit must send the original bytes.
			this.text = this.originalInput = result.text.includes("\r") ? result.text.replace(/\r\n?/g, "\n") : result.text;
			this.phase = "editing";
		} catch (err) {
			if (!this.owned) return;
			this.phase = "load_error";
			this.message = err instanceof Error ? err.message : String(err);
		}
		this.app.touch();
	}

	async send(): Promise<void> {
		if (!this.owned || this.phase !== "editing" || !this.source || !this.atSource || this.waitReason || !this.hasInput) return;
		this.phase = "sending"; // Take ownership synchronously, before the button redraws or any hook runs.
		this.message = "";
		this.app.touch();
		try {
			const text = this.text === this.originalInput ? this.source.text : this.text;
			const result = await this.app.cmd({ type: "resend_message", sourceSessionId: this.sourceSessionId, sourceHistoryToken: this.sourceHistoryToken, entryId: this.source.entryId, text }, this.workspaceId);
			if (!this.owned) return;
			if (isRecord(result) && result.status === "sent") {
				this.app.messageEdits.delete(this.workspaceId);
			} else if (isRecord(result) && result.status === "cancelled") {
				this.phase = "editing";
				this.message = "Navigation was cancelled. The active history is unchanged; nothing was sent.";
			} else if (isRecord(result) && result.status === "not_sent" && typeof result.reason === "string") {
				this.phase = "not_sent";
				this.message = `Tree navigation completed, but your edit was not sent: ${result.reason}`;
			} else {
				throw new EditOutcomeUnknown("the server did not confirm whether the edit was sent");
			}
		} catch (err) {
			if (!this.owned) return;
			this.phase = err instanceof EditOutcomeUnknown ? "unknown" : "editing";
			this.message = err instanceof Error ? err.message : String(err);
		}
		this.app.touch();
	}
}
