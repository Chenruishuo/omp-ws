// Side-question (/btw) drawer: ephemeral Q&A over current context without touching
// the main conversation transcript or interrupting an active turn.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { BtwHistoryRecord, BtwHistoryTurn, SessionSnapshot } from "../../src/shared/protocol.ts";
import { useClock } from "../lib/hooks.ts";
import { app } from "../lib/store.ts";
import { fmtDuration, relAge } from "../lib/time.ts";
import { Md } from "./markdown.tsx";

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
			<div class={`btw-a btw-status-${turn.status}`}>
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
	const [activeId, setActiveId] = useState<string | null>(selectedId ?? records[0]?.id ?? null);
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

	const active = activeId ? records.find(r => r.id === activeId) ?? null : null;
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

				{records.length > 0 && (
					<div class="btw-topics">
						<button
							type="button"
							class={`btw-topic-pill btw-topic-new ${active === null ? "active" : ""}`}
							onClick={() => setActiveId(null)}
							title="Start a new side question topic"
						>
							+ new
						</button>
						{records.map(rec => {
							const st = latestTurn(rec).status;
							return (
								<button
									key={rec.id}
									type="button"
									class={`btw-topic-pill ${active?.id === rec.id ? "active" : ""}`}
									onClick={() => setActiveId(rec.id)}
									title={rec.question}
								>
									<span class={`dot st-${st === "running" ? "running" : st === "error" ? "error" : "idle"}`} />
									<span class="btw-topic-label">{rec.question}</span>
								</button>
							);
						})}
					</div>
				)}

				<div ref={bodyRef} class="drawer-body btw-body">
					{active ? (
						turns.map((turn, i) => (
							<TurnView key={`${active.id}-${i}`} turn={turn} cwd={snapshot.summary.cwd} recordId={active.id} />
						))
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
						disabled={anyRunning || submitting}
						placeholder={
							anyRunning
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
						<button type="button" class="btn-primary" disabled={!question.trim() || submitting} onClick={() => void submit()}>
							ask ↵
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
