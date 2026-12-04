// Collapsible todo-phase strip above the composer.
import { useState } from "preact/hooks";
import type { TodoPhase } from "../../src/shared/protocol.ts";

const GLYPH: Record<string, string> = {
	pending: "○",
	in_progress: "◐",
	completed: "●",
	abandoned: "⊘",
};

export function TodoPanel({ phases }: { phases: TodoPhase[] }) {
	const [open, setOpen] = useState(false);
	const all = phases.flatMap(p => p.tasks);
	const done = all.filter(t => t.status === "completed").length;
	const active = all.find(t => t.status === "in_progress");
	return (
		<div class="todo-panel">
			<button class="todo-head" onClick={() => setOpen(v => !v)}>
				<span class="todo-progress">
					{done}/{all.length}
				</span>
				<span class="todo-current">{active?.content ?? (all.some(t => t.status === "pending") ? "plan" : "plan done")}</span>
				<span class="tool-caret">{open ? "▾" : "▸"}</span>
			</button>
			{open && (
				<div class="todo-body">
					{phases.map((phase, pi) => (
						<div key={pi} class="todo-phase">
							{phase.name && <div class="todo-phase-name">{phase.name}</div>}
							{phase.tasks.map((task, ti) => (
								<div key={ti} class={`todo-task tt-${task.status}`}>
									<span class="todo-glyph">{GLYPH[task.status] ?? "○"}</span>
									{task.content}
								</div>
							))}
						</div>
					))}
				</div>
			)}
		</div>
	);
}
