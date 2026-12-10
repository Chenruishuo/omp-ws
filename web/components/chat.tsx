// Chat pane: header (status, model chip, context, goal), transcript with
// auto-scroll + load-older, todo phases, pending UI, composer.
import { useEffect, useLayoutEffect, useMemo, useRef } from "preact/hooks";
import type { RunningTool, SessionSnapshot, SessionSummary } from "../../src/shared/protocol.ts";
import { isRecord } from "../../src/shared/messages.ts";
import { useApp, useClock } from "../lib/hooks.ts";
import { app } from "../lib/store.ts";
import { fmtDuration } from "../lib/time.ts";
import { historyIdentity, type ScrollAnchor } from "../lib/displayed-history.ts";
import { historyRecoveryFor, type MessageEdit } from "../lib/message-edit.ts";
import { prepareTranscript, projectToolGroups, rowMessageIndex, toolContinuation, type TranscriptItem } from "../lib/transcript.ts";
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

/** A transcript row, tagged with its stable key (`m<message index>…`) so a scroll position can be anchored to it. */
function rowView(item: TranscriptItem, cwd: string) {
	return <div key={item.key} data-key={item.key}><TranscriptItemView item={item} cwd={cwd} /></div>;
}

/** The first row at least partly visible in `el`, and its top relative to the viewport top. */
function visibleRow(el: HTMLElement, body: HTMLElement): { key: string; offset: number } | null {
	const top = el.getBoundingClientRect().top;
	const rows = body.children;
	let lo = 0;
	let hi = rows.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (rows[mid]!.getBoundingClientRect().bottom <= top) lo = mid + 1;
		else hi = mid;
	}
	for (let i = lo; i < rows.length; i++) {
		const row = rows[i] as HTMLElement;
		if (row.dataset.key) return { key: row.dataset.key, offset: row.getBoundingClientRect().top - top };
	}
	return null;
}

/**
 * The row an anchor points at: its own row, else (a key that changed, e.g. a tool batch regrouped at a page
 * boundary) the row holding its message: the last one starting at or before it. "older" when its message
 * precedes the loaded rows. Only direct rows count: rendered content can carry its own data attributes.
 */
function anchorRow(body: HTMLElement, anchor: ScrollAnchor): { row: HTMLElement; exact: boolean } | "older" | null {
	const want = rowMessageIndex(anchor.key);
	let first: number | undefined;
	let holder: HTMLElement | undefined;
	for (const child of body.children) {
		const key = (child as HTMLElement).dataset.key;
		if (!key) continue;
		if (key === anchor.key) return { row: child as HTMLElement, exact: true };
		const index = rowMessageIndex(key);
		if (index === undefined || want === undefined) continue;
		first ??= index;
		if (index <= want) holder = child as HTMLElement;
	}
	if (want !== undefined && first !== undefined && want < first) return "older";
	return holder ? { row: holder, exact: false } : null;
}

/**
 * `rows`: the history identity the shown rows belong to; anchors are recorded and restored only against it.
 * `preview`: rows from the last visit, drawn read-only; they never prove a remembered position is gone.
 * `endsEarly`: a preview window above the conversation's end, whose bottom is not the session's bottom.
 */
function Transcript({ snapshot, rows, preview = false, endsEarly = false, edit, atSource }: {
	snapshot: SessionSnapshot; rows: string | undefined; preview?: boolean; endsEarly?: boolean; edit?: MessageEdit; atSource: boolean;
}) {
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
		const row = item.kind === "user" ? item.editSource : undefined;
		if (!row) return rowView(item, cwd);
		const view = <TranscriptItemView item={item} cwd={cwd} />;
		const active = edit && atSource && edit.matches(row);
		return <div class="editable-message" key={item.key} data-key={item.key} data-message-index={row.index}>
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
			views[i] = rowView(group, cwd);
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

	// Scroll writes of our own (pinning, restoring) must not be recorded as where the user left the session.
	const ownTop = useRef(-1);
	/** The remembered position being restored; held (re-applied as rows resize) until the user scrolls. */
	const restoring = useRef<ScrollAnchor | null>(null);
	const pin = (el: HTMLElement) => {
		el.scrollTop = el.scrollHeight;
		ownTop.current = el.scrollTop;
		// Following new output to the end: this session is now left at its bottom.
		if (!restoring.current && !preview) app.scrollAnchors.delete(snapshot.summary.id);
	};
	const restore = (el: HTMLElement, body: HTMLElement) => {
		const anchor = restoring.current;
		if (!anchor) return;
		const found = anchorRow(body, anchor);
		if (found === "older") {
			// Further back than could be paged in: the oldest loaded rows, with "load older" right there.
			el.scrollTop = 0;
			ownTop.current = el.scrollTop;
		} else if (found) {
			// A row remounts with its tools/thinking collapsed: never carry the offset past its current height.
			const offset = found.exact ? Math.max(anchor.offset, 1 - found.row.offsetHeight) : 0;
			el.scrollTop += found.row.getBoundingClientRect().top - el.getBoundingClientRect().top - offset;
			ownTop.current = el.scrollTop;
		} else {
			restoring.current = null;
			atBottom.current = true;
			pin(el);
		}
	};

	useEffect(() => {
		const el = scrollRef.current;
		const body = bodyRef.current;
		if (!el || !body || edit) return;
		// A resized composer or drawer changes the viewport, and late content (images, rendered blocks)
		// resizes rows without a re-render: keep a position being restored, or stay pinned at the bottom.
		const resize = new ResizeObserver(() => {
			// A removed transcript reports a final zero size before its observer is torn down: not a resize to follow.
			if (!el.isConnected) return;
			if (restoring.current) restore(el, body);
			else if (atBottom.current) pin(el);
		});
		resize.observe(el);
		resize.observe(body);
		return () => resize.disconnect();
	}, [edit]);

	// Layout effects, not effects: the position must be set before the first paint, or a switch shows
	// the top of the transcript for a frame or more and then visibly jumps.
	// Back where these rows were left: the bottom, or the remembered row at its remembered offset.
	useLayoutEffect(() => {
		const el = scrollRef.current;
		const body = bodyRef.current;
		if (!el || !body) return;
		const anchor = app.scrollAnchors.get(snapshot.summary.id);
		// Row keys are message indexes: meaningless in another branch or after a history reload.
		restoring.current = anchor && rows !== undefined && anchor.history === rows ? anchor : null;
		atBottom.current = !restoring.current;
		if (restoring.current) restore(el, body);
		else pin(el);
	}, [snapshot.summary.id, history?.token, rows]);

	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (el && atBottom.current && !edit) pin(el);
	}, [committed, live, working, edit, snapshot.hasMore]);

	// Only the user's own scrolling moves the remembered position or stops following new output: the
	// browser's adjustments (scroll anchoring as rows above resize) and our own writes keep the view in place.
	const intentUntil = useRef(0);
	const dragging = useRef(false);
	useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		const intend = () => { intentUntil.current = performance.now() + 300; };
		const grab = () => { dragging.current = true; }; // the scrollbar, or a selection drag
		const release = () => { dragging.current = false; };
		const key = (event: KeyboardEvent) => {
			const target = event.target as HTMLElement | null;
			// Keys scroll this transcript only from inside it, or with nothing focused.
			if (target && target !== document.body && !el.contains(target)) return;
			if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
			if (["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "].includes(event.key)) intend();
		};
		el.addEventListener("wheel", intend, { passive: true });
		el.addEventListener("touchmove", intend, { passive: true });
		el.addEventListener("focusin", intend); // tabbing to a control scrolls it into view
		el.addEventListener("pointerdown", grab);
		window.addEventListener("pointerup", release);
		window.addEventListener("pointercancel", release);
		window.addEventListener("keydown", key);
		return () => {
			el.removeEventListener("wheel", intend);
			el.removeEventListener("focusin", intend);
			el.removeEventListener("touchmove", intend);
			el.removeEventListener("pointerdown", grab);
			window.removeEventListener("pointerup", release);
			window.removeEventListener("pointercancel", release);
			window.removeEventListener("keydown", key);
		};
	}, []);

	const onScroll = () => {
		const el = scrollRef.current;
		const body = bodyRef.current;
		if (!el || !body || rows === undefined || Math.abs(el.scrollTop - ownTop.current) < 1) return;
		const now = performance.now();
		if (!dragging.current && now > intentUntil.current) return;
		intentUntil.current = Math.max(intentUntil.current, now + 150); // the momentum after a fling is still the user's
		// The user's scroll: it ends any restore and is what this session returns to.
		ownTop.current = -1;
		restoring.current = null;
		const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
		atBottom.current = fromBottom < 60; // following new output is looser than "left at the bottom"
		const row = fromBottom < 2 && !endsEarly ? null : visibleRow(el, body);
		if (row) app.scrollAnchors.set(snapshot.summary.id, { history: rows, ...row });
		else app.scrollAnchors.delete(snapshot.summary.id);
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
				{live.map((item, i) => i === 0 && continuation ? null : rowView(item, cwd))}
				{working && <WorkingBanner summary={snapshot.summary} />}
			</div>
		</div>
	);
}

// Stable empties for a session with no preview yet, so the composer's memoized catalog is not rebuilt every render.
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
	const canInline = !!edit && !edit.needsHistoryReview && edit.atSource;
	const mode = historyRecoveryFor(current?.historyRecovery, edit);
	const recovery = mode ? <HistoryRecovery key={state.currentId} id={state.currentId} mode={mode} /> : null;
	// Inline only beside its row as actually drawn; otherwise detached, so the editor never vanishes.
	const editPanelFor = (inline: boolean) => edit && !inline ? <div class="detached-edit"><MessageEditor edit={edit} atSource={false} pending={!!snapshot?.pendingUi.length}
		onClose={() => edit.close()}>{recovery}</MessageEditor></div> : recovery;
	const live = summary ?? snapshot?.summary;
	if (!live) {
		return (
			<div class="chat-empty">
				{editPanelFor(false) ?? <><span class="spinner" /><p>Loading session…</p></>}
			</div>
		);
	}
	// One render path for loading and loaded. Until the snapshot lands, draw the session's last state
	// (preview) under its live sidebar summary, read-only: every panel (header chips, plan, queue, composer)
	// is in place on the first frame and stays mounted when the fresh snapshot replaces it.
	// Rows of another branch or history view would show stale content under this one: not drawn.
	const preview = state.preview && state.rowsIdentity(state.preview) === historyIdentity(live) ? state.preview : null;
	let previewView: SessionSnapshot | null = null;
	if (preview) {
		// Queue entries the live count no longer matches are stale: never flash them.
		let previewState = preview.state;
		const queue = previewState?.queuedMessages;
		if (previewState && queue && queue.steering.length + queue.followUp.length !== live.queued) {
			const { queuedMessages: _stale, ...rest } = previewState;
			previewState = rest;
		}
		previewView = { ...preview, summary: live, state: previewState };
	}
	const view: SessionSnapshot = snapshot ?? previewView ?? {
		summary: live, messages: NO_MESSAGES, hasMore: false, streaming: null, runningTools: NO_TOOLS, pendingUi: NO_UI,
		state: null, subagents: NO_SUBAGENTS, canvas: null, commands: NO_COMMANDS,
	};
	const loading = !snapshot;
	// A landed snapshot still paging back to where the user left the transcript: its panels are live, but the
	// transcript stays on the preview (already at that place) until the rows reach it. If the rows lost their
	// history authority with no replacement snapshot coming (e.g. the session went to sleep), show the snapshot's.
	const revealing = !!snapshot && state.anchorFetch === snapshot && (!!state.historyOf(snapshot) || state.awaitingSnapshot);
	const transcriptView = snapshot && !revealing ? snapshot : previewView;
	const rows = snapshot && !revealing ? state.rowsIdentity(snapshot) : preview ? state.rowsIdentity(preview) : undefined;
	// A preview drawn above rows already known to reach further: its bottom is not the session's bottom.
	const endsEarly = transcriptView !== snapshot && !!preview && (state.previewEndsEarly(preview)
		|| (snapshot?.messages.at(-1)?.index ?? -1) > (preview.messages.at(-1)?.index ?? -1));
	const inlineEdit = canInline && !!snapshot && transcriptView === snapshot;
	const editPanel = editPanelFor(inlineEdit);

	const st = view.state;
	// While loading, the live summary is fresher than the preview's state for what both carry.
	const model = loading ? view.summary.model ?? st?.model : st?.model ?? view.summary.model;
	// The summary carries the effective level: when it moved while away, the preview's configured level is stale too.
	const thinkingMoved = loading && !!st && view.summary.thinkingLevel !== undefined && view.summary.thinkingLevel !== st.thinkingLevel;
	const thinking = (thinkingMoved ? view.summary.thinkingLevel : st?.configuredThinkingLevel ?? st?.thinkingLevel ?? view.summary.thinkingLevel) ?? "";
	const context = st?.contextUsage;
	const contextPercent = loading ? view.summary.contextPercent ?? context?.percent : context?.percent ?? view.summary.contextPercent;
	// Token counts only beside the percentage they produced.
	const contextTitle = context && contextPercent === context.percent
		? `${context.tokens.toLocaleString()} / ${context.contextWindow.toLocaleString()} tokens` : "Context used";
	const hiddenBtw = new Set(view.btwHidden ?? []);
	const visibleBtw = (view.btw ?? []).filter(r => !hiddenBtw.has(r.id)).length;
	const goal = goalText(st?.goal);
	const status = view.summary.status;
	const modal = state.modal;
	const closeModal = () => { if (app.modal === modal) app.setModal(null); };

	const history = state.historyOf(view);
	// Pickers and drawers act on live state; a preview cannot back them.
	const modals = !loading && status !== "suspended";
	return (
		<div class={`chat${loading ? " loading" : ""}`} aria-busy={loading}>
			<header class="chat-header">
				<div class="chat-titles">
					<span class="chat-title" title={view.summary.ephemeral ? "Ephemeral scratch directory (deleted when closed)" : view.summary.cwd}>
						{view.summary.title || "untitled"}
					</span>
					{view.summary.ephemeral && (
						<span class="temp-pill" title="Ephemeral session — no transcript saved, deleted when closed">temp</span>
					)}
					<span class={`status-pill st-${status}`}>{status}</span>
					{(status === "running" || status === "waiting") && (
						<RunTelemetry summary={view.summary} runningTools={view.runningTools} />
					)}
				</div>
				<div class="chat-tools">
					<button type="button" class="btn-ghost" disabled={loading || status === "suspended"} title="Choose a skill to insert into your draft (/skills)" onClick={() => app.setModal({ kind: "skills", query: "" })}>skills</button>
					{goal && (
						<span class="goal-chip" title={goal}>
							◎ {goal}
						</span>
					)}
					{contextPercent !== undefined && (
						<span class={`context-chip ${contextPercent > 80 ? "hot" : ""}`} title={contextTitle}>
							{Math.round(contextPercent)}%
						</span>
					)}
					<button class="model-chip" title="Change model" disabled={loading || status === "suspended"} onClick={() => app.setModal({ kind: "model", query: "" })}>
						{model ? `${model.provider}/${model.id}` : "model?"}
					</button>
					{st?.thinkingLevels && st.thinkingLevels.length > 0 && (
						<select class="thinking-select" title="Thinking level" value={thinking} disabled={loading || status === "suspended"} onInput={e => app.run({ type: "set_thinking", level: (e.target as HTMLSelectElement).value })}>
							{[...new Set([thinking, ...st.thinkingLevels])].filter(Boolean).map(level => (
								<option key={level} value={level}>
									{level}
								</option>
							))}
						</select>
					)}
					<button
						class={`btn-ghost ${(view.btw ?? []).some(r => (r.followUps?.length ? r.followUps[r.followUps.length - 1]!.status : r.status) === "running") ? "btw-btn-active" : ""}`}
						title="Side questions (/btw) — ask without interrupting this turn"
						disabled={loading || status === "suspended"}
						onClick={() => app.setModal({ kind: "btw" })}
					>
						btw{visibleBtw > 0 ? ` (${visibleBtw})` : ""}
					</button>
					<button class="btn-ghost" title="Compact the conversation" onClick={() => history && app.historyOf(view) === history && app.run({ type: "compact" }, history.workspaceId)} disabled={!history || status === "suspended" || st?.isCompacting}>
						{st?.isCompacting ? "compacting…" : "compact"}
					</button>
					{view.summary.ephemeral ? (
						<button
							class="btn-ghost temp-delete-btn"
							title="Delete this temp chat & clean up (/done)"
							onClick={() => {
								void app.deleteSession(view.summary.id).catch(err => app.toast("error", err instanceof Error ? err.message : String(err)));
							}}
						>
							delete
						</button>
					) : status === "suspended" ? (
						<button
							class="btn-ghost wake-btn"
							title="Wake session (start omp process)"
							onClick={() => void app.wakeSession(view.summary.id).catch(err => app.toast("error", err instanceof Error ? err.message : String(err)))}
						>
							wake
						</button>
					) : status !== "dormant" && (
						<button
							class="btn-ghost sleep-btn"
							title="Close process to free memory/GPU while keeping this session in the sidebar (/sleep)"
							disabled={loading || status === "running" || status === "waiting" || status === "starting" || (view.btw ?? []).some(r => (r.followUps?.length ? r.followUps[r.followUps.length - 1]!.status : r.status) === "running")}
							onClick={() => {
								const guard = history ? { expectedSessionId: history.sessionId, expectedHistoryToken: history.token } : undefined;
								void app.suspendSession(view.summary.id, guard).catch(err => app.toast("error", err instanceof Error ? err.message : String(err)));
							}}
						>
							sleep
						</button>
					)}
					{view.subagents.length > 0 && (
						<button class="btn-ghost" disabled={loading} onClick={() => app.setModal({ kind: "agents" })}>
							agents ({view.subagents.length})
						</button>
					)}
				</div>
			</header>
			{!transcriptView ? (
				<div class="chat-empty">
					<span class="spinner" />
					<p>{status === "dormant" ? "Waking session…" : "Loading session…"}</p>
				</div>
			) : (
				// The preview is a different (read-only) transcript: it gets its own instance.
				<Transcript key={transcriptView === snapshot ? `${view.summary.id}:${history?.token ?? ""}` : `preview:${view.summary.id}`} snapshot={transcriptView} rows={rows}
					preview={transcriptView !== snapshot} endsEarly={endsEarly} edit={edit} atSource={inlineEdit} />
			)}
			{editPanel}
			{status === "suspended" && (
				<div class="suspended-banner">
					<div class="suspended-banner-text">
						<span class="dot st-suspended" />
						<span>
							Session closed — omp process stopped to free memory/GPU.
							{view.messages.length === 0 && !view.state ? " Wake to load history." : " Kept in sidebar."}
						</span>
					</div>
					<button
						type="button"
						class="btn-primary suspended-wake-btn"
						onClick={() => void app.wakeSession(view.summary.id).catch(err => app.toast("error", err instanceof Error ? err.message : String(err)))}
					>
						Wake session
					</button>
				</div>
			)}
			{st?.todoPhases && st.todoPhases.length > 0 && <TodoPanel key={view.summary.id} phases={st.todoPhases} />}
			<PendingUi requests={view.pendingUi} />
			{/* A prompt waits until the conversation it answers is on screen. */}
			<Composer key={state.currentId} loading={loading || transcriptView !== snapshot} snapshot={view} />
			{modals && modal?.kind === "skills" && <SkillPicker commands={view.commands} initialQuery={modal.query}
				onPick={cmd => {
					if (app.modal !== modal || app.currentId !== view.summary.id) return;
					const draft = app.draftFor(view.summary.id);
					// Switching skills replaces just the leading invocation, not its arguments or attachments.
					const args = draft.text.replace(/^\/skill:\S+[ \t]?/, "");
					draft.text = `/${cmd.name} ${args}`;
					draft.focusRequested = true;
					closeModal();
				}} onClose={() => { app.draftFor(view.summary.id).focusRequested = true; closeModal(); }} />}
			{modals && modal?.kind === "model" && <ModelPicker sessionId={view.summary.id} initialQuery={modal.query} onClose={closeModal} />}
			{modals && (modal?.kind === "preset" || modal?.kind === "effort") && <QuickPick choice={modal} snapshot={view} onClose={closeModal} />}
			{modals && modal?.kind === "agents" && <SubagentsDrawer snapshot={view} selectedId={modal.selected} />}
			{modals && modal?.kind === "btw" && <BtwDrawer snapshot={view} selectedId={modal.selected} />}
		</div>
	);
}
