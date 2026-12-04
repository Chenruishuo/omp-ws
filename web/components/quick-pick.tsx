// Small list pickers for slash commands that open a UI in the omp TUI:
// `/modelpreset` (switch preset) and `/effort` (thinking level).
import { useEffect, useRef, useState } from "preact/hooks";
import type { PresetsResponse, SessionSnapshot } from "../../src/shared/protocol.ts";
import { api } from "../lib/api.ts";
import { app, type QuickChoice } from "../lib/store.ts";

interface Row {
	key: string;
	label: string;
	detail?: string;
}

export function QuickPick({ choice, snapshot, onClose }: { choice: QuickChoice; snapshot: SessionSnapshot; onClose: () => void }) {
	const { kind } = choice;
	const [presets, setPresets] = useState<Row[] | null>(null);
	const [error, setError] = useState("");
	const dialog = useRef<HTMLDivElement>(null);
	useEffect(() => { dialog.current?.focus(); }, []);

	const rows = kind === "preset" ? presets : snapshot.state ? effortRows(snapshot) : null;
	useEffect(() => {
		if (kind !== "preset") return;
		let active = true;
		setPresets(null);
		setError("");
		api.presets().then(
			(p: PresetsResponse) => { if (active) setPresets(p.presets.map(x => ({ key: x.name, label: x.name, detail: x.defaultModel }))); },
			err => { if (active) setError(err instanceof Error ? err.message : String(err)); },
		);
		return () => { active = false; };
	}, [kind]);

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !event.isComposing) onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const pick = (row: Row) => {
		if (app.modal !== choice) return;
		if (kind === "preset") {
			// omp owns preset semantics; drive it with its own slash command.
			app.run({ type: "prompt", expectedSessionId: choice.expectedSessionId, expectedHistoryToken: choice.expectedHistoryToken, text: `/modelpreset switch ${row.key}` }, snapshot.summary.id);
		} else {
			app.run({ type: "set_thinking", level: row.key }, snapshot.summary.id);
		}
		onClose();
	};

	return (
		<div class="overlay" onClick={e => e.target === e.currentTarget && onClose()}>
			<div ref={dialog} tabIndex={-1} class="dialog quick-pick" role="dialog" aria-modal="true" aria-label={kind === "preset" ? "Model preset" : "Thinking level"}>
				<div class="picker-heading"><span class="dialog-title">{kind === "preset" ? "Switch model preset" : "Thinking level"}</span><button class="btn-ghost" type="button" onClick={onClose}>Close</button></div>
				{kind === "preset" && error && <div class="form-error">{error}</div>}
				{rows === null && !(kind === "preset" && error) && <div class="drawer-loading"><span class="spinner" /></div>}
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
	const current = snapshot.state?.configuredThinkingLevel ?? snapshot.state?.thinkingLevel;
	const levels = snapshot.state?.thinkingLevels ?? [];
	return levels.map(level => ({ key: level, label: level === current ? `${level} (current)` : level }));
}
