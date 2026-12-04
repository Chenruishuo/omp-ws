// Model picker modal backed by omp's `get_model_picker` (via the `model_picker` command).
import { useEffect, useRef, useState } from "preact/hooks";
import { isRecord } from "../../src/shared/messages.ts";
import { app } from "../lib/store.ts";

interface PickerRow {
	provider?: string;
	id?: string;
	name?: string;
	roles?: { role: string; label: string; auto?: boolean }[];
	thinking?: string[];
	thinkingLevel?: string;
	overContext?: boolean;
	current?: boolean;
	role?: string;
	[k: string]: unknown;
}

interface PickerData {
	rows: PickerRow[];
	recent: number;
	total: number;
}

function parsePicker(data: unknown): PickerData {
	if (!isRecord(data)) return { rows: [], recent: 0, total: 0 };
	const rows = Array.isArray(data.rows) ? data.rows.filter(isRecord) : [];
	return {
		rows: rows as PickerRow[],
		recent: typeof data.recent === "number" ? data.recent : 0,
		total: typeof data.total === "number" ? data.total : rows.length,
	};
}

export function ModelPicker({ onClose, sessionId, initialQuery = "" }: { onClose: () => void; sessionId: string; initialQuery?: string }) {
	const [query, setQuery] = useState(initialQuery);
	const [response, setResponse] = useState<{ query: string; data: PickerData } | null>(null);
	const data = response?.query === query ? response.data : null;
	const [selected, setSelected] = useState(0);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [retry, setRetry] = useState(0);
	const dialog = useRef<HTMLDivElement>(null);

	useEffect(() => {
		let active = true;
		setError("");
		setResponse(null);
		const timer = setTimeout(() => {
			// The server waits for a starting child. Retry on reconnect or explicit user action, not on every permanent spawn error.
			app.cmd({ type: "model_picker", query, limit: 60 }, sessionId).then(result => {
				if (active) { setResponse({ query, data: parsePicker(result) }); setSelected(0); }
			}, err => { if (active) setError(err instanceof Error ? err.message : String(err)); });
		}, 120);
		return () => { active = false; clearTimeout(timer); };
	}, [query, sessionId, app.conn, retry]);

	const pick = (row: PickerRow) => {
		if (busy) return;
		const provider = typeof row.provider === "string" ? row.provider : "";
		const id = typeof row.id === "string" ? row.id : "";
		if (!provider || !id) return;
		setBusy(true);
		app
			.cmd({
				type: "set_model",
				provider,
				modelId: id,
				...(typeof row.thinkingLevel === "string" ? { thinkingLevel: row.thinkingLevel } : {}),
				...(typeof row.role === "string" ? { role: row.role } : {}),
			}, sessionId)
			.then(() => { if (dialog.current) onClose(); })
			.catch(err => {
				setBusy(false);
				app.toast("error", err instanceof Error ? err.message : String(err));
			});
	};

	const onKeyDown = (event: KeyboardEvent) => {
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const next = Math.max(0, Math.min(selected + (event.key === "ArrowDown" ? 1 : -1), (data?.rows.length ?? 0) - 1));
			setSelected(next);
			dialog.current?.querySelector(".picker-rows")?.children[next]?.scrollIntoView({ block: "nearest" });
		} else if (event.key === "Enter") {
			event.preventDefault();
			const row = data?.rows[selected];
			if (row) pick(row);
		}
	};

	return (
		<div
			class="overlay"
			onClick={e => e.target === e.currentTarget && onClose()}
			onKeyDown={e => {
				if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229) {
					e.preventDefault();
					onClose();
				}
			}}
		>
			<div ref={dialog} class="dialog model-picker" role="dialog" aria-modal="true" aria-label="Pick a model">
				<div class="picker-heading"><span class="dialog-title">Choose a model</span><button type="button" class="btn-ghost" onClick={onClose}>Close</button></div>
				<input
					class="picker-search"
					aria-label="Search models"
					placeholder="Search models…  (provider/ filters, @ lists roles)"
					value={query}
					autoFocus
					onInput={e => setQuery((e.target as HTMLInputElement).value)}
					onKeyDown={onKeyDown}
				/>
				<div class="picker-rows">
					{data?.rows.map((row, i) => {
						const label = typeof row.name === "string" && row.name ? row.name : `${String(row.provider ?? "?")}/${String(row.id ?? "?")}`;
						return (
							<button
								key={`${String(row.provider)}/${String(row.id)}/${String(row.role ?? "")}`}
								class={`picker-row ${i === selected ? "selected" : ""} ${row.current ? "current" : ""}`}
								onMouseEnter={() => setSelected(i)}
								onClick={() => pick(row)}
							>
								{i < data.recent && query === "" && <span class="picker-recent">↺</span>}
								<span class="picker-name">{label}</span>
								{typeof row.role === "string" && row.role && <span class="picker-role">@{row.role}</span>}
								{Array.isArray(row.roles) &&
									row.roles.filter(r => isRecord(r) && typeof r.role === "string").map(r => (
										<span key={r.role} class="picker-role">
											{r.label || r.role}
										</span>
									))}
								{typeof row.thinkingLevel === "string" && row.thinkingLevel && <span class="picker-thinking">{row.thinkingLevel}</span>}
								{row.overContext === true && <span class="picker-warn" title="Conversation exceeds this model's context">overflow</span>}
								{row.current === true && <span class="picker-current">current</span>}
							</button>
						);
					})}
					{error ? <div class="form-error">{error} <button class="btn-ghost" onClick={() => setRetry(n => n + 1)}>Retry</button></div>
						: !data ? <div class="drawer-loading"><span class="spinner" /></div>
						: !data.rows.length && <div class="empty-note">No models match.</div>}
				</div>
				<div class="picker-foot">
					{data ? `${data.total} models · ` : ""}↑↓ navigate · Enter picks · Esc closes
				</div>
			</div>
		</div>
	);
}
