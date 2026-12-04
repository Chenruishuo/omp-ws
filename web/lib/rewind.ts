// One picker transaction per opening, owned by the workspace, not by a mounted chat pane.
import type { ImageContent, RewindResult, RewindTargets } from "../../src/shared/protocol.ts";
import type { App } from "./store.ts";

type Draft = { text: string; images: ImageContent[] };
type View =
	| { phase: "loading" | "applying" }
	| { phase: "targets"; list: RewindTargets }
	| { phase: "error" | "unknown"; message: string }
	| { phase: "committed"; message: string; refresh: "needed" | "loading" | "done"; recovery?: Draft };

/** A dispatched mutation cannot be assumed to have failed just because its socket closed. */
export class RewindOutcomeUnknown extends Error {}

export class RewindPicker {
	readonly kind = "rewind";
	view: View = { phase: "loading" };
	constructor(private app: App, readonly workspaceId: string) {}

	private get current(): boolean {
		return this.app.modal === this && this.app.currentId === this.workspaceId;
	}

	async load(): Promise<void> {
		if (!this.current || this.view.phase === "applying" || this.view.phase === "unknown" || this.view.phase === "committed") return;
		const loading: View = { phase: "loading" };
		this.view = loading;
		this.app.touch();
		try {
			const list = await this.app.cmd({ type: "rewind_targets" }, this.workspaceId) as RewindTargets;
			if (!list || typeof list.sourceSessionId !== "string" || !Array.isArray(list.targets)) throw new Error("Invalid rewind targets response.");
			if (this.current && this.view === loading) this.view = { phase: "targets", list };
		} catch (err) {
			if (this.current && this.view === loading) this.view = { phase: "error", message: err instanceof Error ? err.message : String(err) };
		}
		this.app.touch();
	}

	async pick(list: RewindTargets, target: RewindTargets["targets"][number]): Promise<void> {
		if (!this.current || this.view.phase !== "targets" || this.view.list !== list) return;
		const { sourceSessionId } = list;
		if (!this.app.isDisplayedSession(this.workspaceId, sourceSessionId)) return;
		const draft = this.app.draftFor(this.workspaceId);
		if (target.role === "user" && (draft.text || draft.images.length)) return;
		this.view = { phase: "applying" };
		this.app.touch();
		try {
			const result = await this.app.cmd({ type: "rewind", sourceSessionId, entryId: target.entryId }, this.workspaceId) as RewindResult;
			if (!this.current) return;
			if (!result || typeof result.cancelled !== "boolean" || (!result.cancelled && !result.sessionId && !result.historyError)) {
				throw new RewindOutcomeUnknown("The server did not identify the outcome. Inspect the current conversation before starting another rewind.");
			}
			if (result.cancelled) {
				this.view = { phase: "error", message: "Rewind was cancelled. Your draft was not changed." };
				return;
			}
			if (result.unchanged) {
				this.app.setModal(null);
				this.app.toast("info", "Already at this message; no new conversation was created.");
				return;
			}
			const activeId = this.app.snapshot?.state?.sessionId ?? this.app.snapshot?.summary.ompSessionId;
			const recovered = target.role === "user" ? { text: result.text ?? "", images: result.images ?? [] } : undefined;
			const canRestore = !!result.sessionId && activeId === result.sessionId && !draft.text && !draft.images.length;
			if (recovered && canRestore) Object.assign(draft, recovered, { focusRequested: true });
			if (result.historyError || (recovered && !canRestore)) {
				const message = result.historyError ? `Rewind was applied, but history could not be refreshed: ${result.historyError}`
					: "Rewind was applied. The active conversation or draft changed; the earlier input was not inserted.";
				this.view = { phase: "committed", message, refresh: result.historyError ? "needed" : "done", recovery: canRestore ? undefined : recovered };
			} else this.app.setModal(null);
		} catch (err) {
			if (this.current) this.view = { phase: err instanceof RewindOutcomeUnknown ? "unknown" : "error", message: err instanceof Error ? err.message : String(err) };
		} finally {
			this.app.touch();
		}
	}

	async reloadHistory(): Promise<void> {
		const v = this.view;
		if (!this.current || v.phase !== "committed" || v.refresh !== "needed") return;
		v.refresh = "loading";
		this.app.touch();
		try {
			await this.app.cmd({ type: "reload_history" }, this.workspaceId);
			if (!this.current) return;
			v.refresh = "done";
			v.message = "Conversation history refreshed. No additional rewind was performed.";
			if (!v.recovery) this.app.setModal(null);
		} catch (err) {
			v.refresh = "needed";
			v.message = `Rewind was already applied. History refresh failed: ${err instanceof Error ? err.message : String(err)}`;
		} finally {
			this.app.touch();
		}
	}

	useRecoveredDraft(expectedSessionId: string | null): void {
		const v = this.view;
		if (!this.current || v.phase !== "committed" || v.refresh !== "done" || !v.recovery || !this.app.isDisplayedSession(this.workspaceId, expectedSessionId)) return;
		const draft = this.app.draftFor(this.workspaceId);
		if (draft.text || draft.images.length) return;
		Object.assign(draft, v.recovery, { focusRequested: true });
		this.app.setModal(null);
	}
}
