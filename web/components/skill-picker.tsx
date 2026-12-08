import { useMemo, useRef, useState } from "preact/hooks";
import type { SlashCommandInfo } from "../../src/shared/protocol.ts";

export function SkillPicker({ commands, initialQuery, onPick, onClose }: {
	commands: SlashCommandInfo[];
	initialQuery: string;
	onPick: (command: SlashCommandInfo) => void;
	onClose: () => void;
}) {
	const [query, setQuery] = useState(initialQuery);
	const [index, setIndex] = useState(0);
	const list = useRef<HTMLDivElement>(null);
	const skills = useMemo(() => commands.filter(cmd => cmd.source === "skill"), [commands]);
	const matches = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return skills;
		const names: SlashCommandInfo[] = [], descriptions: SlashCommandInfo[] = [];
		for (const skill of skills) {
			if (skill.name.toLowerCase().includes(q)) names.push(skill);
			else if (skill.description?.toLowerCase().includes(q)) descriptions.push(skill);
		}
		return names.concat(descriptions);
	}, [query, skills]);
	const selected = Math.min(index, matches.length - 1);
	return (
		<div class="overlay" onClick={e => e.target === e.currentTarget && onClose()} onKeyDown={e => {
			if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); onClose(); }
		}}>
			<div class="dialog model-picker" role="dialog" aria-modal="true" aria-label="Choose a skill">
				<div class="picker-heading"><span class="dialog-title">Choose a skill</span><button type="button" class="btn-ghost" onClick={onClose}>Close</button></div>
				<input autoFocus class="picker-search" aria-label="Search skills" placeholder="Search skills by name or description…" value={query}
					onInput={e => { setQuery(e.currentTarget.value); setIndex(0); if (list.current) list.current.scrollTop = 0; }}
					onKeyDown={e => {
						if (e.isComposing || e.keyCode === 229 || selected < 0) return;
						if (e.key === "Enter") { e.preventDefault(); onPick(matches[selected]!); }
						else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
							e.preventDefault();
							const next = Math.max(0, Math.min(matches.length - 1, selected + (e.key === "ArrowDown" ? 1 : -1)));
							setIndex(next);
							list.current?.children[next]?.scrollIntoView({ block: "nearest" });
						}
					}} />
				<div class="picker-rows" ref={list}>
					{matches.map((cmd, i) => <button type="button" class={`resume-item ${i === selected ? "selected" : ""}`} key={cmd.name}
						title={cmd.description} onClick={() => onPick(cmd)}>
						<span class="resume-title">/{cmd.name}</span>
						{cmd.description && <span class="resume-meta">{cmd.description}</span>}
					</button>)}
					{!matches.length && <div class="empty-note">{skills.length ? "No matching skills." : "This session exposes no skill commands. Check skills.enableSkillCommands in omp."}</div>}
				</div>
				<div class="picker-foot">{matches.length} skills · ↑↓ navigate · Enter inserts into draft · Esc closes</div>
			</div>
		</div>
	);
}
