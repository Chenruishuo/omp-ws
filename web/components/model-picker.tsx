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

export function ModelPicker({ onClose, initialQuery = "" }: { onClose: () => void; initialQuery?: string }) {
	const [query, setQuery] = useState(initialQuery);
	const [data, setData] = useState<PickerData>({ rows: [], recent: 0, total: 0 });
	const [selected, setSelected] = useState(0);
	const [busy, setBusy] = useState(false);
	const seq = useRef(0);

	useEffect(() => {
		const mySeq = ++seq.current;
		let timer: ReturnType<typeof setTimeout>;
		let attempts = 0;
		const fetchRows = () => {
			app
				.cmd({ type: "model_picker", query, limit: 60 })
				.then(result => {
					if (seq.current === mySeq) {
						setData(parsePicker(result));
						setSelected(0);
					}
				})
				.catch(() => {
					// The omp child may still be starting (picker opened via /model right away).
					if (seq.current === mySeq && attempts++ < 8) timer = setTimeout(fetchRows, 700);
				});
		};
		timer = setTimeout(fetchRows, 120);
		return () => clearTimeout(timer);
	}, [query]);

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
			})
			.then(onClose)
			.catch(err => {
				setBusy(false);
				app.toast("error", err instanceof Error ? err.message : String(err));
			});
	};

	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === "ArrowDown") {
			event.preventDefault();
			setSelected(i => Math.min(i + 1, data.rows.length - 1));
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			setSelected(i => Math.max(i - 1, 0));
		} else if (event.key === "Enter") {
			event.preventDefault();
			const row = data.rows[selected];
			if (row) pick(row);
		} else if (event.key === "Escape") {
			event.preventDefault();
			onClose();
		}
	};

	return (
		<div
			class="overlay"
			onClick={e => e.target === e.currentTarget && onClose()}
			onKeyDown={e => {
				if (e.key === "Escape") {
					e.preventDefault();
					onClose();
				}
			}}
		>
			<div class="dialog model-picker" role="dialog" aria-label="Pick a model">
				<input
					class="picker-search"
					placeholder="Search models…  (provider/ filters, @ lists roles)"
					value={query}
					autoFocus
					onInput={e => setQuery((e.target as HTMLInputElement).value)}
					onKeyDown={onKeyDown}
				/>
				<div class="picker-rows">
					{data.rows.map((row, i) => {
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
					{data.rows.length === 0 && <div class="empty-note">No models match.</div>}
				</div>
				<div class="picker-foot">
					{data.total} models · ↑↓ navigate · Enter picks · Esc closes
				</div>
			</div>
		</div>
	);
}
