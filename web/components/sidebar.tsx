// Session list sidebar: status dots, unread, rename, fold, close, new-session.
import { useState } from "preact/hooks";
import type { SessionStatus, SessionSummary } from "../../src/shared/protocol.ts";
import { api } from "../lib/api.ts";
import { useApp, useClock } from "../lib/hooks.ts";
import { app } from "../lib/store.ts";
import { relAge } from "../lib/time.ts";

const STATUS_LABEL: Record<SessionStatus, string> = {
	dormant: "dormant",
	suspended: "closed (process stopped)",
	starting: "starting",
	idle: "idle",
	running: "running",
	waiting: "needs input",
	exited: "exited",
	error: "error",
};

function SessionRow({ summary, active }: { summary: SessionSummary; active: boolean }) {
	useClock(30_000);
	const [confirming, setConfirming] = useState(false);
	const [renaming, setRenaming] = useState(false);
	const [draft, setDraft] = useState("");
	const unread = app.isUnread(summary);
	const cwdBase = summary.cwd.split("/").filter(Boolean).pop() ?? "/";

	const commitRename = () => {
		setRenaming(false);
		const name = draft.trim();
		if (name && name !== summary.title) app.run({ type: "rename", name }, summary.id);
	};

	const busy = summary.status === "running" || summary.status === "waiting" || summary.status === "starting";
	const ephemeral = !!summary.ephemeral;
	const canSleep = !ephemeral && summary.status !== "suspended";

	const doDelete = () => {
		void app.deleteSession(summary.id).catch(err => app.toast("error", String(err instanceof Error ? err.message : err)));
	};

	return (
		<div
			class={`session-row ${active ? "active" : ""} ${summary.status === "suspended" ? "suspended" : ""} ${ephemeral ? "ephemeral" : ""}`}
			onClick={() => app.selectSession(summary.id)}
			onDblClick={() => {
				setDraft(summary.title);
				setRenaming(true);
			}}
		>
			<span class={`dot st-${summary.status}`} title={STATUS_LABEL[summary.status]} />
			<div class="session-main">
				{renaming ? (
					<input
						class="rename-input"
						value={draft}
						autoFocus
						onClick={e => e.stopPropagation()}
						onInput={e => setDraft((e.target as HTMLInputElement).value)}
						onBlur={commitRename}
						onKeyDown={e => {
							if (e.key === "Enter") commitRename();
							if (e.key === "Escape") setRenaming(false);
						}}
					/>
				) : (
					<div class="session-title" title={summary.title}>
						{unread && <span class="unread-dot" />}
						{summary.title || "untitled"}
					</div>
				)}
				<div class="session-meta">
					{ephemeral ? (
						<span class="temp-tag" title="Ephemeral session — no transcript saved, deleted when closed">temp</span>
					) : (
						<span class="session-cwd" title={summary.cwd}>
							{cwdBase}
						</span>
					)}
					{summary.feishuLinked && <span class="feishu-tag" title="Linked to Feishu">飞</span>}
					{summary.pendingUi > 0 && <span class="pending-tag">?{summary.pendingUi}</span>}
					{summary.queued > 0 && <span class="queued-tag">+{summary.queued}</span>}
					<span class="session-age">{relAge(summary.lastActivityAt)}</span>
				</div>
			</div>
			{confirming ? (
				<span class="confirm-close" onClick={e => e.stopPropagation()}>
					<button class="btn-danger" onClick={doDelete}>
						{ephemeral ? "delete" : "remove"}
					</button>
					<button class="btn-ghost" onClick={() => setConfirming(false)}>
						keep
					</button>
				</span>
			) : (
				<span class="session-actions" onClick={e => e.stopPropagation()}>
					<button
						type="button"
						class="session-fold"
						title={summary.folded ? "Unfold: move back to the main list" : "Fold: tuck into the folded group (keeps running)"}
						aria-label={summary.folded ? "Unfold session" : "Fold session"}
						onClick={() => app.run({ type: "fold", folded: !summary.folded }, summary.id)}
					>
						<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
							{summary.folded
								? <><path d="M4 6.5l4-4 4 4" /><path d="M4 9.5l4 4 4-4" /></>
								: <><path d="M4 2.5l4 4 4-4" /><path d="M4 13.5l4-4 4 4" /></>}
						</svg>
					</button>
					{!ephemeral && (
						<button
							type="button"
							class="session-move"
							disabled={busy}
							title={busy ? "Stop the session before moving it (running)" : "Move session to another working directory"}
							aria-label="Move session to another directory"
							onClick={() => app.setModal({ kind: "move-session", summary })}
						>
							<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
								<path d="M2.2 4.4a1.2 1.2 0 0 1 1.2-1.2h3l1.4 1.6h4.8a1.2 1.2 0 0 1 1.2 1.2v5.6a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2z" />
								<path d="M8 7.2v3.4" />
								<path d="M6.5 9l1.5 1.6L9.5 9" />
							</svg>
						</button>
					)}
					{canSleep && (
						<button
							type="button"
							class="session-sleep"
							disabled={busy}
							title={busy ? "Stop the session before closing its process" : "Close process (free memory/GPU, keep in sidebar)"}
							aria-label="Close session process"
							onClick={() => {
								void app.suspendSession(summary.id).catch(err => app.toast("error", err instanceof Error ? err.message : String(err)));
							}}
						>
							<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
								<path d="M8 2.2v5.2" />
								<path d="M4.6 4.4a5.3 5.3 0 1 0 6.8 0" />
							</svg>
						</button>
					)}
					<button
						type="button"
						class="session-x"
						title={ephemeral ? (busy ? "Delete running temp chat" : "Delete temp chat immediately") : "Remove session from sidebar (transcript stays on disk)"}
						aria-label={ephemeral ? "Delete temp chat" : "Remove session from sidebar"}
						onClick={() => {
							if (ephemeral && !busy) doDelete();
							else setConfirming(true);
						}}
					>
						×
					</button>
				</span>
			)}
		</div>
	);
}

export function Sidebar({ mobile = false }: { mobile?: boolean }) {
	const state = useApp();
	const [creatingTemp, setCreatingTemp] = useState(false);
	const open = state.sessions.filter(s => !s.folded);
	const folded = state.sessions.filter(s => s.folded);
	// A closed group still shows the selected session, so the open chat never loses its row.
	const foldedShown = state.foldedOpen ? folded : folded.filter(s => s.id === state.currentId);
	const foldedAttention = folded.filter(s => s.pendingUi > 0 || s.status === "waiting").length;
	const foldedUnread = folded.some(s => app.isUnread(s));
	const closeOrCollapse = () => {
		if (mobile) {
			app.phoneSidebar = false;
			app.touch();
		} else {
			app.toggleSidebar();
		}
	};
	const openTemp = () => {
		if (creatingTemp) return;
		setCreatingTemp(true);
		void app.createTempSession()
			.catch(err => app.toast("error", err instanceof Error ? err.message : String(err)))
			.finally(() => setCreatingTemp(false));
	};
	return (
		<aside class={`sidebar ${!mobile && state.sidebarCollapsed ? "collapsed" : ""}`}>
			<div class="sidebar-head">
				<span class="brand">
					omp<span class="brand-accent">·</span>ws
				</span>
				<div class="sidebar-head-actions">
					<button
						type="button"
						class="btn-ghost temp-session-btn"
						disabled={creatingTemp}
						title="Quick temp chat — no folder needed, deleted when closed (/temp)"
						aria-label="New temporary chat"
						onClick={openTemp}
					>
						⚡
					</button>
					<button class="btn-ghost new-session-btn" title="New session" onClick={() => app.setModal({ kind: "new-session" })}>
						+ new
					</button>
					<button class="btn-ghost sidebar-toggle-btn" title={mobile ? "Close sidebar" : "Collapse sidebar"} aria-label={mobile ? "Close sidebar" : "Collapse sidebar"} onClick={closeOrCollapse}>
						‹
					</button>
				</div>
			</div>
			<div class="session-list">
				{open.map(s => (
					<SessionRow key={s.id} summary={s} active={s.id === state.currentId} />
				))}
				{folded.length > 0 && (
					<button type="button" class="folded-head" aria-expanded={state.foldedOpen} onClick={() => app.toggleFoldedGroup()}>
						<span class="folded-caret">{state.foldedOpen ? "▾" : "▸"}</span>
						folded · {folded.length}
						{foldedUnread && <span class="unread-dot" />}
						{foldedAttention > 0 && <span class="pending-tag" title="Folded sessions waiting for input">?{foldedAttention}</span>}
					</button>
				)}
				{foldedShown.map(s => (
					<SessionRow key={s.id} summary={s} active={s.id === state.currentId} />
				))}
				{state.sessions.length === 0 && <div class="empty-note">No sessions yet.</div>}
			</div>
			<div class="sidebar-foot">
				<span class={`conn conn-${state.conn}`}>{state.conn === "open" ? "connected" : state.conn}</span>
				{state.version && <span class="version">v{state.version}</span>}
			</div>
		</aside>
	);
}
