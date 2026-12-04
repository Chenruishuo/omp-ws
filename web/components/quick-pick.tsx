// Small list pickers for slash commands that open a UI in the omp TUI:
// `/modelpreset` (switch preset) and `/effort` (thinking level).
import { useEffect, useState } from "preact/hooks";
import type { PresetsResponse, SessionSnapshot } from "../../src/shared/protocol.ts";
import { api } from "../lib/api.ts";
import { app } from "../lib/store.ts";

interface Row {
	key: string;
	label: string;
	detail?: string;
}

export function QuickPick({ kind, snapshot, onClose }: { kind: "preset" | "effort"; snapshot: SessionSnapshot; onClose: () => void }) {
	const [rows, setRows] = useState<Row[] | null>(null);
	const [error, setError] = useState("");

	const levelsKey = (snapshot.state?.thinkingLevels ?? []).join(",");
	useEffect(() => {
		setError("");
		if (kind !== "preset") {
			const options = effortRows(snapshot);
			// Levels arrive with get_state shortly after a dormant session wakes; show the spinner until then.
			setRows(options.length > 0 ? options : null);
			return;
		}
		setRows(null);
		api.presets().then(
			(p: PresetsResponse) => setRows(p.presets.map(x => ({ key: x.name, label: x.name, ...(x.defaultModel ? { detail: x.defaultModel } : {}) }))),
			err => setError(err instanceof Error ? err.message : String(err)),
		);
	}, [kind, levelsKey]);

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const pick = (row: Row) => {
		if (kind === "preset") {
			// omp owns preset semantics; drive it with its own slash command.
			app.prompt(`/modelpreset switch ${row.key}`, []).catch(err => app.toast("error", err instanceof Error ? err.message : String(err)));
		} else {
			app.run({ type: "set_thinking", level: row.key });
		}
		onClose();
	};

	return (
		<div class="overlay" onClick={e => e.target === e.currentTarget && onClose()}>
			<div class="dialog quick-pick" role="dialog" aria-label={kind === "preset" ? "Model preset" : "Thinking level"}>
				<div class="dialog-title">{kind === "preset" ? "Switch model preset" : "Thinking level"}</div>
				{error && <div class="form-error">{error}</div>}
				{rows === null && !error && <div class="drawer-loading"><span class="spinner" /></div>}
				{rows !== null && rows.length === 0 && <div class="empty-note">Nothing to pick.</div>}
				{rows !== null && rows.length > 0 && (
					<div class="resume-list">
						{rows.map(row => (
							<button key={row.key} type="button" class="resume-item" onClick={() => pick(row)}>
								<span class="resume-title">{row.label}</span>
								{row.detail && <span class="resume-meta">{row.detail}</span>}
							</button>
						))}
					</div>
				)}
			</div>
		</div>
	);
}

function effortRows(snapshot: SessionSnapshot): Row[] {
	const current = snapshot.state?.thinkingLevel;
	const levels = snapshot.state?.thinkingLevels ?? [];
	return levels.map(level => ({ key: level, label: level === current ? `${level} (current)` : level }));
}
