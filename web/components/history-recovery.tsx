import { useState } from "preact/hooks";
import type { SessionSummary } from "../../src/shared/protocol.ts";
import { app } from "../lib/store.ts";

// A reload may outlive its editor or chat pane; those mounts must not dispatch it twice.
const pending = new Set<string>();

/** Read-only recovery; never navigate or submit the edit again. */
export function HistoryRecovery({ id, mode }: { id: string; mode: NonNullable<SessionSummary["historyRecovery"]> }) {
	const [result, setResult] = useState<"done" | { error: string } | null>(null);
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
			await app.reloadHistory(id);
			setResult("done");
		} catch (err) {
			setResult({ error: err instanceof Error ? err.message : String(err) });
		} finally {
			pending.delete(id);
			app.touch();
		}
	};
	return <div class="history-recovery">
		<span role="status">Inspect the active path in this same conversation. Reloading history does not navigate or send a message.</span>
		<button type="button" class="btn-ghost reload-history" disabled={pending.has(id) || app.conn !== "open"} onClick={() => void reload()}>
			{pending.has(id) ? "Reloading history…" : "Reload history"}
		</button>
		{result === "done" && <span role="status">History reloaded. Inspect the conversation; this refresh did not send anything.</span>}
		{result && typeof result === "object" && <span role="alert" class="form-error">History could not be reloaded: {result.error}</span>}
	</div>;
}
