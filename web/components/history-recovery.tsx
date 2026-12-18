import { useState } from "preact/hooks";
import type { SessionSummary } from "../../src/shared/protocol.ts";
import type { MessageEdit } from "../lib/message-edit.ts";
import { app, type ReloadedHistory } from "../lib/store.ts";

// A reload may outlive its editor or chat pane; those mounts must not dispatch it twice.
const pending = new Set<string>();

// The ACK and the requested snapshot can arrive in either order. Never authorize a later edit or path.
type Review = { history: ReloadedHistory; edit?: MessageEdit };

/** Read-only recovery; never navigate or submit the edit again. */
export function HistoryRecovery({ id, mode }: { id: string; mode: NonNullable<SessionSummary["historyRecovery"]> }) {
	const [result, setResult] = useState<Review | { error: string } | null>(null);
	const edit = app.messageEdits.get(id);
	if (mode === "resume") {
		return <div class="history-recovery">
			<span role="status">An older version lost track of this workspace’s native session. Choose the saved conversation to recover it.</span>
			<button type="button" class="btn-ghost" onClick={() => app.setModal({ kind: "new-session", resumeOnly: true })}>Resume session…</button>
		</div>;
	}
	const reload = async () => {
		if (pending.has(id) || app.currentId !== id) return;
		pending.add(id);
		setResult(null);
		app.touch();
		try {
			const history = await app.reloadHistory(id);
			setResult({ history, edit });
		} catch (err) {
			setResult({ error: err instanceof Error ? err.message : String(err) });
		} finally {
			pending.delete(id);
			app.touch();
		}
	};
	const history = result && "history" in result && result.edit === edit ? result.history : undefined;
	const displayed = () => history && !pending.has(id) && app.conn === "open" && !app.anchorFetch
		&& app.isDisplayedSession(id, history.sessionId, history.historyToken);
	const notSent = edit?.phase === "not_sent";
	const canRestore = () => displayed() && edit?.phase === "not_sent" && app.messageEdits.get(id) === edit
		&& history?.sessionId === edit.sourceSessionId && history.historyToken !== edit.sourceHistoryToken;
	const restore = () => {
		if (!canRestore() || !edit?.source || !history) return;
		const draft = app.draftFor(id);
		if (draft.uncertainEdit || draft.text || draft.images.length || draft.files.length || draft.pendingImages || draft.pendingUploads) {
			app.toast("warning", "Save or clear your current draft and attachments first. Your edit is still here.");
			return;
		}
		draft.text = edit.text;
		draft.images = edit.source.images;
		draft.recoveredEdit = history;
		draft.focusRequested = true;
		edit.close();
	};
	return <div class="history-recovery">
		<span role="status">{notSent
			? "Reload history to check where the conversation ends. This won’t send your edit or rewind again."
			: "Inspect the active path in this same conversation. Reloading history does not navigate or send a message."}</span>
		<button type="button" class="btn-ghost reload-history" disabled={pending.has(id) || app.conn !== "open"} onClick={() => void reload()}>
			{pending.has(id) ? "Reloading history…" : "Reload history"}
		</button>
		{history && <span role="status">{!displayed() ? "The reloaded history is not on screen yet. If the path changed, reload again."
			: notSent && !canRestore() ? "This is not a new path in the original conversation. Check the conversation before continuing."
			: "History reloaded. Review the conversation before continuing."}</span>}
		{canRestore() && <button type="button" class="btn-ghost" onClick={restore}>Move edit to input</button>}
		{result && "error" in result && <span role="alert" class="form-error">History could not be reloaded: {result.error}</span>}
	</div>;
}
