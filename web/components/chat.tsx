// Chat pane: header (status, model chip, context, goal), transcript with
// auto-scroll + load-older, todo phases, pending UI, composer.
import { useEffect, useLayoutEffect, useMemo, useRef } from "preact/hooks";
import type { RunningTool, SessionSnapshot, SessionSummary } from "../../src/shared/protocol.ts";
import { isRecord } from "../../src/shared/messages.ts";
import { useApp, useClock } from "../lib/hooks.ts";
import { app } from "../lib/store.ts";
import { fmtDuration } from "../lib/time.ts";
import { historyRecoveryFor, type MessageEdit } from "../lib/message-edit.ts";
import { prepareTranscript, projectToolGroups, toolContinuation } from "../lib/transcript.ts";
import { BtwDrawer } from "./btw-drawer.tsx";
import { Composer } from "./composer.tsx";
import { SkillPicker } from "./skill-picker.tsx";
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

const QUIET_SHOW_MS = 5_000;
const QUIET_SLOW_MS = 15_000;
const QUIET_STALLED_MS = 45_000;

function RunTelemetry({ summary, runningTools }: { summary: SessionSummary; runningTools: RunningTool[] }) {
	useClock(1000);
	const now = app.serverNow();
	const active = summary.status === "running" || summary.status === "waiting";
	if (!active) return null;
	const elapsedMs = summary.runStartedAt !== undefined ? Math.max(0, now - summary.runStartedAt) : null;
	const quietMs = summary.lastProgressAt !== undefined ? Math.max(0, now - summary.lastProgressAt) : null;
	if (elapsedMs === null && quietMs === null) return null;
	const waiting = summary.status === "waiting";
	const hasTool = runningTools.length > 0;
	const level = waiting
		? "wait"
		: quietMs !== null && quietMs >= QUIET_STALLED_MS
			? "stalled"
			: quietMs !== null && quietMs >= QUIET_SLOW_MS
				? "slow"
				: "live";
	const quietLabel = quietMs !== null ? (hasTool ? `tool quiet ${fmtDuration(quietMs)}` : `quiet ${fmtDuration(quietMs)}`) : "";
	const tooltip = waiting
		? `Waiting for your input${elapsedMs !== null ? ` (${fmtDuration(elapsedMs)} elapsed)` : ""}`
		: `${elapsedMs !== null ? `Running for ${fmtDuration(elapsedMs)}` : "Running"}${quietMs !== null ? ` · Last model/tool activity ${fmtDuration(quietMs)} ago` : ""}${quietMs !== null && quietMs >= QUIET_STALLED_MS ? " (may be stalled)" : ""}`;
	return (
		<span class={`run-telemetry rt-${level}`} title={tooltip}>
			<span class="rt-dot" aria-hidden="true" />
			{elapsedMs !== null && <span class="rt-elapsed">{fmtDuration(elapsedMs)}</span>}
			{!waiting && quietMs !== null && quietMs >= QUIET_SHOW_MS && (
				<>
					{elapsedMs !== null && <span class="rt-sep">·</span>}
					<span class="rt-quiet">{quietLabel}</span>
				</>
			)}
		</span>
	);
}

function WorkingBanner({ summary }: { summary: SessionSummary }) {
	useClock(1000);
	const now = app.serverNow();
	const elapsedMs = summary.runStartedAt !== undefined ? Math.max(0, now - summary.runStartedAt) : null;
	const quietMs = summary.lastProgressAt !== undefined ? Math.max(0, now - summary.lastProgressAt) : null;
	const stalled = quietMs !== null && quietMs >= QUIET_STALLED_MS;
	const slow = quietMs !== null && quietMs >= QUIET_SLOW_MS;
	return (
		<div class={`working-note ${stalled ? "wn-stalled" : slow ? "wn-slow" : ""}`}>
			<span class="spinner" />
			<span>{stalled ? "no response — may be stalled" : "thinking…"}</span>
			{elapsedMs !== null && elapsedMs >= 1000 && <span class="working-timer">{fmtDuration(elapsedMs)}</span>}
			{quietMs !== null && quietMs >= QUIET_SHOW_MS && (
				<span class="working-quiet">· quiet {fmtDuration(quietMs)}</span>
			)}
		</div>
	);
}

function Transcript({ snapshot, edit, atSource }: { snapshot: SessionSnapshot; edit?: MessageEdit; atSource: boolean }) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const atBottom = useRef(true);
	const focusAfterCancel = useRef<HTMLButtonElement | null>(null);
	const history = app.historyOf(snapshot);
	const cwd = snapshot.summary.cwd;
	const recorded = useMemo(() => prepareTranscript(snapshot.messages), [snapshot.messages]);
	const running = useMemo(() => new Map(snapshot.runningTools.map(tool => [tool.toolCallId, tool])), [snapshot.runningTools]);
	const live = useMemo(() => recorded.stream(snapshot.streaming, running), [recorded, snapshot.streaming, running]);
	const continuation = toolContinuation(recorded.items, live);
	const pending = !!snapshot.pendingUi.length;

	// The editor is a mutable command object. Its phase/outcome and current blocking reason
	// must still redraw inline, even if neither the row nor the editor identity changed.
	const recordedViews = useMemo(() => recorded.items.map(item => {
		const view = <TranscriptItemView key={item.key} item={item} cwd={cwd} />;
		const row = item.kind === "user" ? item.editSource : undefined;
		if (!row) return view;
		const active = edit && atSource && edit.matches(row);
		return <div class="editable-message" key={item.key} data-message-index={row.index}>
			{active ? <MessageEditor edit={edit} atSource pending={pending || snapshot.summary.status === "suspended"} onClose={() => {
				edit.close();
				focusAfterCancel.current = scrollRef.current?.querySelector<HTMLButtonElement>(`[data-message-index="${row.index}"] .message-edit-trigger`) ?? null;
			}} /> : view}
			<button type="button" class="btn-ghost message-edit-trigger" hidden={!!active} disabled={!!edit || !history || snapshot.summary.status === "suspended"} aria-label="Edit message"
				onClick={() => history && app.openMessageEdit(history, row)}>Edit</button>
		</div>;
	}), [recorded, cwd, history, edit, atSource, edit?.phase, edit?.message, edit?.waitReason, pending, snapshot.summary.status]);

	// A reused fragment skips diffing all its descendants on text deltas. Tool partials
	// can target *any* loaded call; replace only those groups, keeping their original keys.
	const committed = useMemo(() => {
		let views = recordedViews;
		projectToolGroups(recorded.items, running, continuation, (i, group) => {
			if (views === recordedViews) views = views.slice();
			views[i] = <TranscriptItemView key={group.key} item={group} cwd={cwd} />;
		});
		return <>{views}</>;
	}, [recordedViews, recorded, cwd, running, continuation]);
	const working = snapshot.summary.status === "running" && !snapshot.streaming && !snapshot.runningTools.length;

	useLayoutEffect(() => {
		if (!edit && focusAfterCancel.current) {
			focusAfterCancel.current.focus();
			focusAfterCancel.current = null;
		}
	}, [edit]);

	useEffect(() => {
		const el = scrollRef.current;
		const body = bodyRef.current;
		if (!el || !body || edit) return;
		// A resized composer or drawer changes the viewport, and late content (images, rendered
		// blocks) grows the rows without a re-render; either way stay pinned when at the bottom.
		const resize = new ResizeObserver(() => { if (atBottom.current) el.scrollTop = el.scrollHeight; });
		resize.observe(el);
		resize.observe(body);
		return () => resize.disconnect();
	}, [edit]);

	// Layout effects, not effects: the scroll must land before the first paint, or a switch shows
	// the top of the transcript for a frame or more and then visibly jumps to the bottom.
	useLayoutEffect(() => {
		atBottom.current = true;
		const el = scrollRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [snapshot.summary.id, history?.token]);

	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (el && atBottom.current && !edit) el.scrollTop = el.scrollHeight;
	}, [committed, live, working, edit, snapshot.hasMore]);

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
			<div ref={bodyRef}>
				{snapshot.hasMore && (
					<button class="load-older" disabled={!history || history.loadingOlder} onClick={loadOlder}>
						{history?.loadingOlder ? "loading…" : "↑ load older messages"}
					</button>
				)}
				{committed}
				{live.map((item, i) => i === 0 && continuation ? null : <TranscriptItemView key={item.key} item={item} cwd={cwd} />)}
				{working && <WorkingBanner summary={snapshot.summary} />}
			</div>
		</div>
	);
}

// Stable empties for the loading composer, so its memoized catalog and history are not rebuilt every render.
const NO_MESSAGES: SessionSnapshot["messages"] = [];
const NO_TOOLS: SessionSnapshot["runningTools"] = [];
const NO_UI: SessionSnapshot["pendingUi"] = [];
const NO_SUBAGENTS: SessionSnapshot["subagents"] = [];
const NO_COMMANDS: SessionSnapshot["commands"] = [];
export function Chat() {
	const state = useApp();
	const snapshot = state.snapshot;
	const summary = state.sessions.find(s => s.id === state.currentId);

	if (!state.currentId) {
		return (
			<div class="chat-empty">
				<div class="empty-logo">omp·ws</div>
				<p>Create a session to start.</p>
				<div class="empty-actions">
					<button type="button" class="btn-primary" onClick={() => app.setModal({ kind: "new-session" })}>
						+ New session
					</button>
					<button
						type="button"
						class="btn-ghost"
						onClick={() => void app.createTempSession().catch(err => app.toast("error", err instanceof Error ? err.message : String(err)))}
					>
						⚡ Quick temp chat
					</button>
				</div>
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
		if (!summary) {
			return (
				<div class="chat-empty">
					{editPanel ?? <><span class="spinner" /><p>Loading session…</p></>}
				</div>
			);
		}
		// Same element structure as the loaded view, so the composer stays mounted (and focused) when the snapshot lands.
		const preview = state.preview;
		return (
			<div class="chat loading" aria-busy="true">
				<header class="chat-header">
					<div class="chat-titles">
						<span class="chat-title">{summary.title || "untitled"}</span>
						<span class={`status-pill st-${summary.status}`}>{summary.status}</span>
						<span class="spinner" title="Loading the current state…" />
					</div>
					{summary.model && (
						<div class="chat-tools">
							<button class="model-chip" disabled>{`${summary.model.provider}/${summary.model.id}`}</button>
						</div>
					)}
				</header>
				{preview ? <Transcript key={`preview:${preview.summary.id}`} snapshot={preview} atSource={false} /> : (
					<div class="chat-empty">
						<span class="spinner" />
						<p>{summary.status === "dormant" ? "Waking session…" : "Loading session…"}</p>
					</div>
				)}
				{editPanel}
				<Composer key={state.currentId} loading snapshot={{
					summary, messages: preview?.messages ?? NO_MESSAGES, hasMore: false, streaming: null, runningTools: NO_TOOLS, pendingUi: NO_UI,
					state: null, subagents: NO_SUBAGENTS, canvas: null, commands: preview?.commands ?? NO_COMMANDS,
				}} />
			</div>
		);
	}

	const st = snapshot.state;
	const model = st?.model ?? snapshot.summary.model;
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
					<span class="chat-title" title={snapshot.summary.ephemeral ? "Ephemeral scratch directory (deleted when closed)" : snapshot.summary.cwd}>
						{snapshot.summary.title || "untitled"}
					</span>
					{snapshot.summary.ephemeral && (
						<span class="temp-pill" title="Ephemeral session — no transcript saved, deleted when closed">temp</span>
					)}
					<span class={`status-pill st-${status}`}>{status}</span>
					{(status === "running" || status === "waiting") && (
						<RunTelemetry summary={snapshot.summary} runningTools={snapshot.runningTools} />
					)}
				</div>
				<div class="chat-tools">
					<button type="button" class="btn-ghost" disabled={status === "suspended"} title="Choose a skill to insert into your draft (/skills)" onClick={() => app.setModal({ kind: "skills", query: "" })}>skills</button>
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
					<button class="model-chip" title="Change model" disabled={status === "suspended"} onClick={() => app.setModal({ kind: "model", query: "" })}>
						{model ? `${model.provider}/${model.id}` : "model?"}
					</button>
					{st?.thinkingLevels && st.thinkingLevels.length > 0 && (
						<select class="thinking-select" title="Thinking level" value={thinking} disabled={status === "suspended"} onInput={e => app.run({ type: "set_thinking", level: (e.target as HTMLSelectElement).value })}>
							{[...new Set([thinking, ...st.thinkingLevels])].filter(Boolean).map(level => (
								<option key={level} value={level}>
									{level}
								</option>
							))}
						</select>
					)}
					<button
						class={`btn-ghost ${(snapshot.btw ?? []).some(r => (r.followUps?.length ? r.followUps[r.followUps.length - 1]!.status : r.status) === "running") ? "btw-btn-active" : ""}`}
						title="Side questions (/btw) — ask without interrupting this turn"
						disabled={status === "suspended"}
						onClick={() => app.setModal({ kind: "btw" })}
					>
						btw{(snapshot.btw?.length ?? 0) > 0 ? ` (${snapshot.btw!.length})` : ""}
					</button>
					<button class="btn-ghost" title="Compact the conversation" onClick={() => history && app.historyOf(snapshot) === history && app.run({ type: "compact" }, history.workspaceId)} disabled={!history || status === "suspended" || st?.isCompacting}>
						{st?.isCompacting ? "compacting…" : "compact"}
					</button>
					{snapshot.summary.ephemeral ? (
						<button
							class="btn-ghost temp-delete-btn"
							title="Delete this temp chat & clean up (/done)"
							onClick={() => {
								void app.deleteSession(snapshot.summary.id).catch(err => app.toast("error", err instanceof Error ? err.message : String(err)));
							}}
						>
							delete
						</button>
					) : status === "suspended" ? (
						<button
							class="btn-ghost wake-btn"
							title="Wake session (start omp process)"
							onClick={() => void app.wakeSession(snapshot.summary.id).catch(err => app.toast("error", err instanceof Error ? err.message : String(err)))}
						>
							wake
						</button>
					) : status !== "dormant" && (
						<button
							class="btn-ghost sleep-btn"
							title="Close process to free memory/GPU while keeping this session in the sidebar (/sleep)"
							disabled={status === "running" || status === "waiting" || status === "starting" || (snapshot.btw ?? []).some(r => (r.followUps?.length ? r.followUps[r.followUps.length - 1]!.status : r.status) === "running")}
							onClick={() => {
								const guard = history ? { expectedSessionId: history.sessionId, expectedHistoryToken: history.token } : undefined;
								void app.suspendSession(snapshot.summary.id, guard).catch(err => app.toast("error", err instanceof Error ? err.message : String(err)));
							}}
						>
							sleep
						</button>
					)}
					{snapshot.subagents.length > 0 && (
						<button class="btn-ghost" onClick={() => app.setModal({ kind: "agents" })}>
							agents ({snapshot.subagents.length})
						</button>
					)}
				</div>
			</header>
			<Transcript key={`${snapshot.summary.id}:${history?.token ?? ""}`} snapshot={snapshot} edit={edit} atSource={inlineEdit} />
			{editPanel}
			{status === "suspended" && (
				<div class="suspended-banner">
					<div class="suspended-banner-text">
						<span class="dot st-suspended" />
						<span>
							Session closed — omp process stopped to free memory/GPU.
							{snapshot.messages.length === 0 && !snapshot.state ? " Wake to load history." : " Kept in sidebar."}
						</span>
					</div>
					<button
						type="button"
						class="btn-primary suspended-wake-btn"
						onClick={() => void app.wakeSession(snapshot.summary.id).catch(err => app.toast("error", err instanceof Error ? err.message : String(err)))}
					>
						Wake session
					</button>
				</div>
			)}
			{st?.todoPhases && st.todoPhases.length > 0 && <TodoPanel phases={st.todoPhases} />}
			<PendingUi requests={snapshot.pendingUi} />
			<Composer key={state.currentId} snapshot={snapshot} />
			{status !== "suspended" && modal?.kind === "skills" && <SkillPicker commands={snapshot.commands} initialQuery={modal.query}
				onPick={cmd => {
					if (app.modal !== modal || app.currentId !== snapshot.summary.id) return;
					const draft = app.draftFor(snapshot.summary.id);
					// Switching skills replaces just the leading invocation, not its arguments or attachments.
					const args = draft.text.replace(/^\/skill:\S+[ \t]?/, "");
					draft.text = `/${cmd.name} ${args}`;
					draft.focusRequested = true;
					closeModal();
				}} onClose={() => { app.draftFor(snapshot.summary.id).focusRequested = true; closeModal(); }} />}
			{status !== "suspended" && modal?.kind === "model" && <ModelPicker sessionId={snapshot.summary.id} initialQuery={modal.query} onClose={closeModal} />}
			{status !== "suspended" && (modal?.kind === "preset" || modal?.kind === "effort") && <QuickPick choice={modal} snapshot={snapshot} onClose={closeModal} />}
			{status !== "suspended" && modal?.kind === "agents" && <SubagentsDrawer snapshot={snapshot} selectedId={modal.selected} />}
			{status !== "suspended" && modal?.kind === "btw" && <BtwDrawer snapshot={snapshot} selectedId={modal.selected} />}
		</div>
	);
}
