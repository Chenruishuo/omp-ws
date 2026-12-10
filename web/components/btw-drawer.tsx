// Side-question (/btw) drawer: ephemeral Q&A over current context without touching
// the main conversation transcript or interrupting an active turn.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { BtwHistoryRecord, BtwHistoryTurn, SessionSnapshot } from "../../src/shared/protocol.ts";
import { useClock } from "../lib/hooks.ts";
import { app } from "../lib/store.ts";
import { fmtDuration, relAge } from "../lib/time.ts";
import { CopyButton, Md } from "./markdown.tsx";

function latestTurn(rec: BtwHistoryRecord): BtwHistoryTurn {
	return rec.followUps?.length ? rec.followUps[rec.followUps.length - 1]! : rec;
}

function BtwLiveTimer({ startedAt }: { startedAt: number }) {
	useClock(1000);
	return <span class="btw-timer">{fmtDuration(app.serverNow() - startedAt)}</span>;
}

function TurnView({ turn, cwd, recordId }: { turn: BtwHistoryTurn; cwd: string; recordId: string }) {
	const running = turn.status === "running";
	return (
		<div class="btw-turn">
			<div class="btw-q">
				<span class="btw-q-tag">Q</span>
				<div class="btw-q-text">{turn.question}</div>
			</div>
			<div class={`btw-a btw-status-${turn.status}`} data-copy-scope>
				{turn.answer ? (
					<Md text={turn.answer} cwd={cwd} streaming={running} />
				) : running ? (
					<div class="btw-thinking">
						<span class="spinner" /> thinking…
					</div>
				) : turn.error ? (
					<div class="msg-error">⚠ {turn.error}</div>
				) : (
					<div class="empty-note">({turn.status})</div>
				)}
				<div class="btw-turn-foot">
					{running ? (
						<>
							<span class="btw-badge btw-badge-running">
								<span class="spinner" /> streaming <BtwLiveTimer startedAt={turn.createdAt} />
							</span>
							<button
								type="button"
								class="btn-ghost btw-stop"
								onClick={() => app.run({ type: "btw_cancel", recordId })}
							>
								stop
							</button>
						</>
					) : (
						<>
							{turn.status !== "complete" && (
								<span class={`btw-badge btw-badge-${turn.status}`}>{turn.status}</span>
							)}
							<span class="btw-age">{relAge(turn.updatedAt)}</span>
							{turn.answer && <CopyButton text={turn.answer} />}
						</>
					)}
				</div>
				{turn.error && turn.answer && <div class="msg-error">⚠ {turn.error}</div>}
			</div>
		</div>
	);
}

export function BtwDrawer({ snapshot, selectedId }: { snapshot: SessionSnapshot; selectedId?: string }) {
	const records = snapshot.btw ?? [];
	// Hidden topics stay in omp; this workspace only leaves them out unless asked to list them.
	const hidden = new Set(snapshot.btwHidden ?? []);
	const hiddenCount = records.filter(r => hidden.has(r.id)).length;
	const [showHidden, setShowHidden] = useState(false);
	const listing = showHidden && hiddenCount > 0;
	const shown = records.filter(r => hidden.has(r.id) === listing);
	const [activeId, setActiveId] = useState<string | null>(selectedId ?? shown[0]?.id ?? null);
	const [question, setQuestion] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const drawerRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);

	// Auto-select newly arriving top record only when the user is not composing a draft for another topic.
	const topId = records[0]?.id ?? null;
	const prevTopRef = useRef<string | null>(topId);
	useEffect(() => {
		if (topId && topId !== prevTopRef.current && !question.trim()) {
			setActiveId(topId);
		}
		prevTopRef.current = topId;
	}, [topId]);

	const active = activeId ? shown.find(r => r.id === activeId) ?? null : null;
	const runningRecord = records.find(r => latestTurn(r).status === "running") ?? null;
	const anyRunning = runningRecord !== null;

	useLayoutEffect(() => {
		if (anyRunning || submitting) drawerRef.current?.focus();
		else inputRef.current?.focus();
	}, [activeId, anyRunning, submitting]);

	useEffect(() => {
		const el = bodyRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [active?.id, active?.answer, active?.followUps?.length, active ? latestTurn(active).answer : ""]);

	useEffect(() => {
		const el = inputRef.current;
		if (!el) return;
		el.style.height = "0px";
		el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
	}, [question]);

	const close = () => app.setModal(null);

	const setHidden = async (rec: BtwHistoryRecord, hide: boolean) => {
		try {
			await app.cmd({ type: "btw_hide", recordId: rec.id, hidden: hide }, snapshot.summary.id);
			setActiveId(null);
			if (!hide && hiddenCount <= 1) setShowHidden(false);
		} catch (err) {
			app.toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const submit = async () => {
		const q = question.trim();
		if (!q || submitting || anyRunning) return;
		const history = app.historyOf(snapshot);
		if (!history) {
			app.toast("warning", "Wait for the current conversation to load. Nothing was sent.");
			return;
		}
		setSubmitting(true);
		const targetRecordId = active?.id;
		setQuestion("");
		try {
			await app.cmd(
				{
					type: "btw",
					question: q,
					...(targetRecordId ? { recordId: targetRecordId } : {}),
					expectedSessionId: history.sessionId,
					expectedHistoryToken: history.token,
				},
				history.workspaceId,
			);
		} catch (err) {
			setQuestion(q);
			app.toast("error", err instanceof Error ? err.message : String(err));
		} finally {
			setSubmitting(false);
		}
	};

	const turns: BtwHistoryTurn[] = active ? [active, ...(active.followUps ?? [])] : [];

	return (
		<div
			class="overlay drawer-overlay"
			onClick={e => e.target === e.currentTarget && close()}
			onKeyDown={e => {
				if (e.key === "Escape" && !e.isComposing) {
					e.stopPropagation();
					close();
				}
			}}
		>
			<div ref={drawerRef} tabIndex={-1} class="drawer btw-drawer" role="dialog" aria-modal="true" aria-label="Side questions (/btw)">
				<div class="drawer-head">
					<div class="btw-head-title">
						<span>Side questions (/btw)</span>
						<span class="btw-head-sub">sidecar Q&A · does not alter main transcript</span>
					</div>
					<button type="button" class="btn-ghost" onClick={close} aria-label="Close">
						×
					</button>
				</div>

				{(shown.length > 0 || hiddenCount > 0) && (
					<div class="btw-topics">
						{!listing && (
							<button
								type="button"
								class={`btw-topic-pill btw-topic-new ${active === null ? "active" : ""}`}
								onClick={() => setActiveId(null)}
								title="Start a new side question topic"
							>
								+ new
							</button>
						)}
						{shown.map(rec => {
							const st = latestTurn(rec).status;
							return (
								<button
									key={rec.id}
									type="button"
									class={`btw-topic-pill ${active?.id === rec.id ? "active" : ""} ${listing ? "btw-topic-hidden" : ""}`}
									onClick={() => setActiveId(rec.id)}
									title={rec.question}
								>
									<span class={`dot st-${st === "running" ? "running" : st === "error" ? "error" : "idle"}`} />
									<span class="btw-topic-label">{rec.question}</span>
								</button>
							);
						})}
						{hiddenCount > 0 && (
							<button
								type="button"
								class="btw-topic-pill btw-topic-toggle"
								onClick={() => {
									setShowHidden(!listing);
									setActiveId(null);
								}}
								title={listing ? "Back to visible topics" : "List topics hidden in this workspace (omp still keeps them)"}
							>
								{listing ? "← visible" : `hidden (${hiddenCount})`}
							</button>
						)}
					</div>
				)}

				<div ref={bodyRef} class="drawer-body btw-body">
					{active ? (
						<>
							{turns.map((turn, i) => (
								<TurnView key={`${active.id}-${i}`} turn={turn} cwd={snapshot.summary.cwd} recordId={active.id} />
							))}
							<div class="btw-topic-actions">
								<button
									type="button"
									class="btn-ghost"
									disabled={latestTurn(active).status === "running"}
									title={listing ? "Show this topic again" : "Hide this topic in omp-ws; omp keeps its record"}
									onClick={() => void setHidden(active, !listing)}
								>
									{listing ? "unhide" : "hide"}
								</button>
							</div>
						</>
					) : listing ? (
						<div class="btw-empty">
							<p>Hidden topics are left out of this workspace; omp still keeps them. Pick one to read or show it again.</p>
						</div>
					) : (
						<div class="btw-empty">
							<p>Ask a quick side question about the current conversation without interrupting or polluting the main turn.</p>
							<p class="btw-empty-hint">Tip: You can also type <code>/btw your question</code> directly in the main composer at any time.</p>
						</div>
					)}
				</div>

				<div class="btw-composer">
					<textarea
						ref={inputRef}
						class="ui-input btw-input"
						rows={1}
						value={question}
						disabled={anyRunning || submitting || listing}
						placeholder={
							listing
								? "Showing hidden topics — go back to ask"
								: anyRunning
									? "Waiting for current /btw answer…"
									: active
										? "Ask a follow-up in this side thread… (Enter to send)"
										: "Ask a side question… (Enter to send)"
						}
						onInput={e => setQuestion((e.target as HTMLTextAreaElement).value)}
						onKeyDown={e => {
							if (e.isComposing || e.keyCode === 229) return;
							if (e.key === "Enter" && !e.shiftKey) {
								e.preventDefault();
								void submit();
							}
						}}
					/>
					{anyRunning || submitting ? (
						<button
							type="button"
							class="btn-stop"
							onClick={() => app.run(runningRecord ? { type: "btw_cancel", recordId: runningRecord.id } : { type: "btw_cancel" })}
						>
							stop
						</button>
					) : (
						<button type="button" class="btn-primary" disabled={!question.trim() || submitting || listing} onClick={() => void submit()}>
							ask ↵
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
