// Chat pane: header (status, model chip, context, goal), transcript with
// auto-scroll + load-older, todo phases, pending UI, composer.
import { useEffect, useLayoutEffect, useMemo, useRef } from "preact/hooks";
import type { SessionSnapshot } from "../../src/shared/protocol.ts";
import { isRecord } from "../../src/shared/messages.ts";
import { useApp } from "../lib/hooks.ts";
import { app } from "../lib/store.ts";
import { historyRecoveryFor, type MessageEdit } from "../lib/message-edit.ts";
import { buildTranscript } from "../lib/transcript.ts";
import { Composer } from "./composer.tsx";
import { TranscriptItemView } from "./messages.tsx";
import { MessageEditor } from "./message-editor.tsx";
import { HistoryRecovery } from "./history-recovery.tsx";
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

function Transcript({ snapshot, edit, atSource }: { snapshot: SessionSnapshot; edit?: MessageEdit; atSource: boolean }) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const atBottom = useRef(true);
	const focusAfterCancel = useRef<HTMLButtonElement | null>(null);
	const history = app.historyOf(snapshot);

	const items = useMemo(
		() => buildTranscript({ messages: snapshot.messages, streaming: snapshot.streaming, runningTools: snapshot.runningTools }),
		[snapshot.messages, snapshot.streaming, snapshot.runningTools, snapshot.messages.length, snapshot.streaming?.message.content.length],
	);

	useLayoutEffect(() => {
		if (!edit && focusAfterCancel.current) {
			focusAfterCancel.current.focus();
			focusAfterCancel.current = null;
		}
	}, [edit]);

	useEffect(() => {
		const el = scrollRef.current;
		if (el && atBottom.current && !edit) el.scrollTop = el.scrollHeight;
	});

	// Jump to bottom when switching sessions.
	useEffect(() => {
		atBottom.current = true;
		const el = scrollRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [snapshot.summary.id, history?.token]);

	const onScroll = () => {
		const el = scrollRef.current;
		if (!el) return;
		atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
	};

	const loadOlder = () => {
		if (!history || history.loadingOlder) return;
		const el = scrollRef.current;
		const prevHeight = el?.scrollHeight ?? 0;
		history.loadOlder(app)
			.then(merged => {
				if (merged) requestAnimationFrame(() => {
					if (el && app.historyOf(snapshot) === history) el.scrollTop += el.scrollHeight - prevHeight;
				});
			})
			.catch(err => { if (app.historyOf(snapshot) === history) app.toast("error", err instanceof Error ? err.message : String(err)); });
	};

	return (
		<div ref={scrollRef} class="transcript" onScroll={onScroll}>
			{snapshot.hasMore && (
				<button class="load-older" disabled={!history || history.loadingOlder} onClick={loadOlder}>
					{history?.loadingOlder ? "loading…" : "↑ load older messages"}
				</button>
			)}
			{items.map(item => {
				const view = <TranscriptItemView key={item.key} item={item} cwd={snapshot.summary.cwd} />;
				const row = item.kind === "user" ? item.editSource : undefined;
				if (!row) return view;
				const active = edit && atSource && edit.matches(row);
				return <div class="editable-message" key={item.key} data-message-index={row.index}>
					{active ? <MessageEditor edit={edit} atSource pending={!!snapshot.pendingUi.length} onClose={() => {
						edit.close();
						focusAfterCancel.current = scrollRef.current?.querySelector<HTMLButtonElement>(`[data-message-index="${row.index}"] .message-edit-trigger`) ?? null;
					}} /> : view}
					<button type="button" class="btn-ghost message-edit-trigger" hidden={!!active} disabled={!!edit || !history} aria-label="Edit message"
						onClick={() => history && app.openMessageEdit(history, row)}>Edit</button>
				</div>;
			})}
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
	const edit = state.messageEdits.get(state.currentId);
	const current = snapshot?.summary ?? summary;
	// The original row can disappear when the active path changes. Keep its outcome and recovery reachable.
	const inlineEdit = !!edit && !edit.needsHistoryReview && edit.atSource;
	const mode = historyRecoveryFor(current?.historyRecovery, edit);
	const recovery = mode ? <HistoryRecovery key={state.currentId} id={state.currentId} mode={mode} /> : null;
	const editPanel = edit && !inlineEdit ? <div class="detached-edit"><MessageEditor edit={edit} atSource={false} pending={!!snapshot?.pendingUi.length}
		onClose={() => edit.close()}>{recovery}</MessageEditor></div> : recovery;
	if (!snapshot) {
		return (
			<div class="chat-empty">
				{editPanel ?? <><span class="spinner" /><p>{summary?.status === "dormant" ? "Waking session…" : "Loading session…"}</p></>}
			</div>
		);
	}

	const st = snapshot.state;
	const model = st?.model;
	const thinking = st?.configuredThinkingLevel ?? st?.thinkingLevel ?? snapshot.summary.thinkingLevel ?? "";
	const context = st?.contextUsage;
	const goal = goalText(st?.goal);
	const status = snapshot.summary.status;
	const modal = state.modal;
	const closeModal = () => { if (app.modal === modal) app.setModal(null); };

	const history = state.historyOf(snapshot);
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
					<button class="model-chip" title="Change model" onClick={() => app.setModal({ kind: "model", query: "" })}>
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
					<button class="btn-ghost" title="Compact the conversation" onClick={() => history && app.historyOf(snapshot) === history && app.run({ type: "compact" }, history.workspaceId)} disabled={!history || st?.isCompacting}>
						{st?.isCompacting ? "compacting…" : "compact"}
					</button>
					{snapshot.subagents.length > 0 && (
						<button class="btn-ghost" onClick={() => app.setModal({ kind: "agents" })}>
							agents ({snapshot.subagents.length})
						</button>
					)}
				</div>
			</header>
			<Transcript snapshot={snapshot} edit={edit} atSource={inlineEdit} />
			{editPanel}
			{st?.todoPhases && st.todoPhases.length > 0 && <TodoPanel phases={st.todoPhases} />}
			<PendingUi requests={snapshot.pendingUi} />
			<Composer key={snapshot.summary.id} snapshot={snapshot} />
			{modal?.kind === "model" && <ModelPicker sessionId={snapshot.summary.id} initialQuery={modal.query} onClose={closeModal} />}
			{(modal?.kind === "preset" || modal?.kind === "effort") && <QuickPick choice={modal} snapshot={snapshot} onClose={closeModal} />}
			{modal?.kind === "agents" && <SubagentsDrawer snapshot={snapshot} selectedId={modal.selected} />}
		</div>
	);
}
