// App shell: login screen, two-pane desktop layout with draggable splitter,
// single-pane phone layout, toasts.
import { useEffect, useRef, useState } from "preact/hooks";
import { useApp, useNarrow } from "./lib/hooks.ts";
import { app } from "./lib/store.ts";
import { Board } from "./components/board.tsx";
import { Chat } from "./components/chat.tsx";
import { NewSessionDialog } from "./components/new-session.tsx";
import { Sidebar } from "./components/sidebar.tsx";

function Login() {
	const state = useApp();
	const [password, setPassword] = useState("");
	return (
		<div class="login-screen">
			<div class="login-card">
				<div class="brand brand-big">
					omp<span class="brand-accent">·</span>ws
				</div>
				<p class="login-hint">This workspace is password-protected.</p>
				<input
					type="password"
					class="ui-input"
					placeholder="password"
					value={password}
					autoFocus
					onInput={e => setPassword((e.target as HTMLInputElement).value)}
					onKeyDown={e => e.key === "Enter" && void app.login(password)}
				/>
				{state.loginError && <div class="form-error">{state.loginError}</div>}
				<button class="btn-primary" onClick={() => void app.login(password)}>
					Unlock
				</button>
			</div>
		</div>
	);
}

function Splitter({ containerRef }: { containerRef: { current: HTMLElement | null } }) {
	const dragging = useRef(false);
	useEffect(() => {
		const onMove = (event: PointerEvent) => {
			if (!dragging.current) return;
			const host = containerRef.current;
			if (!host) return;
			const rect = host.getBoundingClientRect();
			const width = Math.min(Math.max(rect.right - event.clientX, 260), rect.width - 320);
			app.setSplit(width);
		};
		const onUp = () => {
			dragging.current = false;
			document.body.classList.remove("dragging");
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
		window.addEventListener("pointercancel", onUp);
		return () => {
			onUp();
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			window.removeEventListener("pointercancel", onUp);
		};
	}, []);
	return (
		<div
			class="splitter"
			title="Drag to resize · double-click to balance"
			onPointerDown={e => {
				e.preventDefault();
				dragging.current = true;
				document.body.classList.add("dragging");
			}}
			onDblClick={() => {
				const host = containerRef.current;
				if (host) app.setSplit(host.getBoundingClientRect().width / 2);
			}}
		/>
	);
}

function Toasts() {
	const state = useApp();
	if (state.toasts.length === 0) return null;
	return (
		<div class="toasts">
			{state.toasts.map(toast => (
				<div key={toast.id} class={`toast toast-${toast.level}`}>
					<span class="toast-msg">{toast.message}</span>
					<button type="button" class="toast-x" aria-label="Dismiss notification" onClick={() => app.dismissToast(toast.id)}>×</button>
				</div>
			))}
		</div>
	);
}

export function App() {
	const state = useApp();
	const narrow = useNarrow();
	const boardHidden = !narrow && state.boardCollapsed;
	const mainRef = useRef<HTMLDivElement>(null);

	if (state.conn === "login") return <Login />;
	if (state.conn === "boot") {
		return (
			<div class="login-screen">
				<span class="spinner" />
			</div>
		);
	}

	const snapshot = state.snapshot;
	const current = snapshot?.summary ?? state.sessions.find(s => s.id === state.currentId);
	const canvasUnread = current && state.boards[current.id]?.canvasBadge;
	const showBoardLabel = canvasUnread ? "Show board (Canvas updated)" : "Show board";

	return (
		<div class={`app ${narrow ? "narrow" : ""}`}>
			{!narrow && <Sidebar />}
			{!narrow && state.sidebarCollapsed && (
				<button type="button" class="sidebar-expand-rail" title="Show sidebar" aria-label="Show sidebar" onClick={() => app.toggleSidebar()}>
					›
				</button>
			)}
			{narrow && (
				<header class="phone-header">
					<button class="btn-ghost" onClick={() => ((app.phoneSidebar = !app.phoneSidebar), app.touch())}>
						☰
					</button>
					<span class="brand">
						omp<span class="brand-accent">·</span>ws
					</span>
					<div class="phone-switch">
						<button class={state.mobilePane === "chat" ? "active" : ""} onClick={() => ((app.mobilePane = "chat"), app.touch())}>
							chat
						</button>
						<button class={state.mobilePane === "board" ? "active" : ""} onClick={() => ((app.mobilePane = "board"), app.touch())}>
							board
						</button>
					</div>
				</header>
			)}
			{narrow && state.phoneSidebar && (
				<div class="phone-sidebar-overlay" onClick={e => e.target === e.currentTarget && ((app.phoneSidebar = false), app.touch())}>
					<Sidebar mobile />
				</div>
			)}
			<div ref={mainRef} class="main-area">
				{(!narrow || state.mobilePane === "chat") && (
					<section class="chat-pane">
						<Chat />
					</section>
				)}
				{/* The board needs only the session's cwd: render it at once on a switch, keyed so no pane shows another session's state. */}
				{!narrow && current && !boardHidden && <Splitter containerRef={mainRef} />}
				{current && boardHidden && (
					<button type="button" class="sidebar-expand-rail board-expand-rail" title={showBoardLabel} aria-label={showBoardLabel} onClick={() => app.setBoardCollapsed(false)}>
						‹
						{canvasUnread && <span class="tab-badge" aria-hidden="true" />}
					</button>
				)}
				{current && (!narrow || state.mobilePane === "board") && (
					<section class="board-pane" hidden={boardHidden} style={!narrow && state.splitPx > 0 ? { width: `${state.splitPx}px`, flex: "none" } : undefined}>
						{/* No canvas until the snapshot: its document is always the current one, so a preview's title/version would mislabel it. */}
						<Board key={current.id} sessionId={current.id} cwd={current.cwd} canvas={snapshot ? snapshot.canvas : undefined} hidden={boardHidden} />
					</section>
				)}
			</div>
			{state.modal?.kind === "new-session" && <NewSessionDialog resumeOnly={!!state.modal.resumeOnly} />}
			{state.modal?.kind === "move-session" && <NewSessionDialog resumeOnly={false} move={state.modal.summary} />}
			{state.conn !== "open" && (
				<div class="reconnect-banner">
					<span class="spinner" /> reconnecting…
				</div>
			)}
			<Toasts />
		</div>
	);
}
