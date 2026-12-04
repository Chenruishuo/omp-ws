// Chat pane: header (status, model chip, context, goal), transcript with
// auto-scroll + load-older, todo phases, pending UI, composer.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { DisplayMessage, SessionSnapshot } from "../../src/shared/protocol.ts";
import { isRecord } from "../../src/shared/messages.ts";
import { useApp } from "../lib/hooks.ts";
import { app } from "../lib/store.ts";
import { buildTranscript } from "../lib/transcript.ts";
import { Composer } from "./composer.tsx";
import { TranscriptItemView } from "./messages.tsx";
import { QuickPick } from "./quick-pick.tsx";
import { ModelPicker } from "./model-picker.tsx";
import { PendingUi } from "./pending-ui.tsx";
import { SubagentsDrawer } from "./subagents.tsx";
import { TodoPanel } from "./todos.tsx";

function goalText(goal: unknown): string {
	if (typeof goal === "string") return goal;
	if (isRecord(goal)) {
		for (const key of ["objective", "title", "text", "goal", "description"]) {
			const value = goal[key];
			if (typeof value === "string" && value) return value;
		}
	}
	return "";
}

function Transcript({ snapshot }: { snapshot: SessionSnapshot }) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const atBottom = useRef(true);
	const [loadingOlder, setLoadingOlder] = useState(false);

	const items = useMemo(
		() => buildTranscript({ messages: snapshot.messages, streaming: snapshot.streaming, runningTools: snapshot.runningTools }),
		[snapshot.messages, snapshot.streaming, snapshot.runningTools, snapshot.messages.length, snapshot.streaming?.message.content.length],
	);

	useEffect(() => {
		const el = scrollRef.current;
		if (el && atBottom.current) el.scrollTop = el.scrollHeight;
	});

	// Jump to bottom when switching sessions.
	useEffect(() => {
		atBottom.current = true;
		const el = scrollRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [snapshot.summary.id]);

	const onScroll = () => {
		const el = scrollRef.current;
		if (!el) return;
		atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
	};

	const loadOlder = () => {
		const first = snapshot.messages[0];
		if (!first || loadingOlder) return;
		setLoadingOlder(true);
		const el = scrollRef.current;
		const prevHeight = el?.scrollHeight ?? 0;
		app
			.cmd({ type: "older_messages", before: first.index, limit: 100 })
			.then(data => {
				if (!isRecord(data) || !Array.isArray(data.messages)) return;
				const older = data.messages.filter((m): m is DisplayMessage => isRecord(m) && typeof m.index === "number");
				const have = new Set(snapshot.messages.map(m => m.index));
				snapshot.messages = [...older.filter(m => !have.has(m.index)), ...snapshot.messages].sort((a, b) => a.index - b.index);
				snapshot.hasMore = data.hasMore === true;
				app.touch();
				requestAnimationFrame(() => {
					if (el) el.scrollTop += el.scrollHeight - prevHeight;
				});
			})
			.catch(err => app.toast("error", err instanceof Error ? err.message : String(err)))
			.finally(() => setLoadingOlder(false));
	};

	return (
		<div ref={scrollRef} class="transcript" onScroll={onScroll}>
			{snapshot.hasMore && (
				<button class="load-older" disabled={loadingOlder} onClick={loadOlder}>
					{loadingOlder ? "loading…" : "↑ load older messages"}
				</button>
			)}
			{items.map(item => (
				<TranscriptItemView key={item.key} item={item} cwd={snapshot.summary.cwd} />
			))}
			{snapshot.summary.status === "running" && !snapshot.streaming && snapshot.runningTools.length === 0 && (
				<div class="working-note">
					<span class="spinner" /> working…
				</div>
			)}
		</div>
	);
}

export function Chat() {
	const state = useApp();
	const snapshot = state.snapshot;
	const summary = state.sessions.find(s => s.id === state.currentId);

	if (!state.currentId) {
		return (
			<div class="chat-empty">
				<div class="empty-logo">omp·ws</div>
				<p>Create a session to start.</p>
			</div>
		);
	}
	if (!snapshot) {
		return (
			<div class="chat-empty">
				<span class="spinner" />
				<p>{summary?.status === "dormant" ? "Waking session…" : "Loading session…"}</p>
			</div>
		);
	}

	const st = snapshot.state;
	const model = st?.model;
	const thinking = st?.configuredThinkingLevel ?? st?.thinkingLevel ?? snapshot.summary.thinkingLevel ?? "";
	const context = st?.contextUsage;
	const goal = goalText(st?.goal);
	const status = snapshot.summary.status;

	return (
		<div class="chat">
			<header class="chat-header">
				<div class="chat-titles">
					<span class="chat-title" title={snapshot.summary.cwd}>
						{snapshot.summary.title || "untitled"}
					</span>
					<span class={`status-pill st-${status}`}>{status}</span>
				</div>
				<div class="chat-tools">
					{goal && (
						<span class="goal-chip" title={goal}>
							◎ {goal}
						</span>
					)}
					{context && (
						<span class={`context-chip ${context.percent > 80 ? "hot" : ""}`} title={`${context.tokens.toLocaleString()} / ${context.contextWindow.toLocaleString()} tokens`}>
							{Math.round(context.percent)}%
						</span>
					)}
					<button class="model-chip" title="Change model" onClick={() => ((app.modelPickerQuery = ""), app.touch())}>
						{model ? `${model.provider}/${model.id}` : "model?"}
					</button>
					{st?.thinkingLevels && st.thinkingLevels.length > 0 && (
						<select class="thinking-select" title="Thinking level" value={thinking} onInput={e => app.run({ type: "set_thinking", level: (e.target as HTMLSelectElement).value })}>
							{[...new Set([thinking, ...st.thinkingLevels])].filter(Boolean).map(level => (
								<option key={level} value={level}>
									{level}
								</option>
							))}
						</select>
					)}
					<button class="btn-ghost" title="Compact the conversation" onClick={() => app.run({ type: "compact" })} disabled={st?.isCompacting}>
						{st?.isCompacting ? "compacting…" : "compact"}
					</button>
					{snapshot.subagents.length > 0 && (
						<button class="btn-ghost" onClick={() => ((app.subagentDrawer = app.subagentDrawer ? null : ""), app.touch())}>
							agents ({snapshot.subagents.length})
						</button>
					)}
				</div>
			</header>
			<Transcript snapshot={snapshot} />
			{st?.todoPhases && st.todoPhases.length > 0 && <TodoPanel phases={st.todoPhases} />}
			<PendingUi requests={snapshot.pendingUi} />
			<Composer snapshot={snapshot} />
			{state.modelPickerQuery !== null && (
				<ModelPicker initialQuery={state.modelPickerQuery} onClose={() => ((app.modelPickerQuery = null), app.touch())} />
			)}
			{state.quickPick !== null && <QuickPick kind={state.quickPick} snapshot={snapshot} onClose={() => ((app.quickPick = null), app.touch())} />}
			{state.subagentDrawer !== null && <SubagentsDrawer snapshot={snapshot} />}
		</div>
	);
}
