// Session list sidebar: status dots, unread, rename, close, new-session.
import { useState } from "preact/hooks";
import type { SessionStatus, SessionSummary } from "../../src/shared/protocol.ts";
import { api } from "../lib/api.ts";
import { useApp, useClock } from "../lib/hooks.ts";
import { app } from "../lib/store.ts";
import { relAge } from "../lib/time.ts";

const STATUS_LABEL: Record<SessionStatus, string> = {
	dormant: "dormant",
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

	return (
		<div
			class={`session-row ${active ? "active" : ""}`}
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
					<span class="session-cwd" title={summary.cwd}>
						{cwdBase}
					</span>
					{summary.feishuLinked && <span class="feishu-tag" title="Linked to Feishu">飞</span>}
					{summary.pendingUi > 0 && <span class="pending-tag">?{summary.pendingUi}</span>}
					{summary.queued > 0 && <span class="queued-tag">+{summary.queued}</span>}
					<span class="session-age">{relAge(summary.lastActivityAt)}</span>
				</div>
			</div>
			{confirming ? (
				<span class="confirm-close" onClick={e => e.stopPropagation()}>
					<button
						class="btn-danger"
						onClick={() => {
							void api.deleteSession(summary.id).then(
								() => void app.refreshSessions(),
								err => app.toast("error", String(err instanceof Error ? err.message : err)),
							);
						}}
					>
						close
					</button>
					<button class="btn-ghost" onClick={() => setConfirming(false)}>
						keep
					</button>
				</span>
			) : (
				<button
					class="session-x"
					title="Close session"
					onClick={e => {
						e.stopPropagation();
						setConfirming(true);
					}}
				>
					×
				</button>
			)}
		</div>
	);
}

export function Sidebar({ mobile = false }: { mobile?: boolean }) {
	const state = useApp();
	const closeOrCollapse = () => {
		if (mobile) {
			app.phoneSidebar = false;
			app.touch();
		} else {
			app.toggleSidebar();
		}
	};
	return (
		<aside class={`sidebar ${!mobile && state.sidebarCollapsed ? "collapsed" : ""}`}>
			<div class="sidebar-head">
				<span class="brand">
					omp<span class="brand-accent">·</span>ws
				</span>
				<div class="sidebar-head-actions">
					<button class="btn-ghost new-session-btn" title="New session" onClick={() => app.setModal({ kind: "new-session" })}>
						+ new
					</button>
					<button class="btn-ghost sidebar-toggle-btn" title={mobile ? "Close sidebar" : "Collapse sidebar"} aria-label={mobile ? "Close sidebar" : "Collapse sidebar"} onClick={closeOrCollapse}>
						‹
					</button>
				</div>
			</div>
			<div class="session-list">
				{state.sessions.map(s => (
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
