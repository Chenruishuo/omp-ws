import { useState } from "preact/hooks";
import { app } from "../lib/store.ts";

/** Read-only recovery after a branch. Never repeat the mutation, even if this refresh fails. */
export function ReloadHistory({ workspaceId }: { workspaceId: string }) {
	const [state, setState] = useState<"idle" | "loading" | "done" | { error: string }>("idle");
	const reload = async () => {
		if (state === "loading" || app.currentId !== workspaceId) return;
		setState("loading");
		try {
			await app.cmd({ type: "reload_history" }, workspaceId);
			setState("done");
		} catch (err) {
			setState({ error: err instanceof Error ? err.message : String(err) });
		}
	};
	return <div class="history-recovery">
		<button type="button" class="btn-ghost reload-history" disabled={state === "loading"} onClick={() => void reload()}>
			{state === "loading" ? "Reloading history…" : "Reload history"}
		</button>
		{state === "done" && <span role="status">History reloaded. Inspect the conversation; this refresh did not send anything.</span>}
		{typeof state === "object" && <span role="alert" class="form-error">History could not be reloaded: {state.error}</span>}
	</div>;
}
