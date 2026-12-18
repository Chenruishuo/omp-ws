// Right board: Canvas | Files | Git | Viewer tabs.
import { useEffect, useRef } from "preact/hooks";
import type { CanvasInfo } from "../../src/shared/protocol.ts";
import { useApp } from "../lib/hooks.ts";
import type { BoardTab } from "../lib/store.ts";
import { app } from "../lib/store.ts";
import { FilesPane } from "./files.tsx";
import { GitPane } from "./git.tsx";
import { Viewer } from "./viewer.tsx";

const TABS: { id: BoardTab; label: string }[] = [
	{ id: "canvas", label: "Canvas" },
	{ id: "files", label: "Files" },
	{ id: "git", label: "Git" },
	{ id: "viewer", label: "Viewer" },
];

/** `canvas` is undefined while the session loads: draw nothing rather than a flash of "No canvas yet". */
function CanvasPane({ canvas }: { canvas: CanvasInfo | null | undefined }) {
	if (canvas === undefined) return null;
	if (!canvas) {
		return (
			<div class="empty-note">
				No canvas yet — the agent draws here with the <code>canvas_show</code> tool.
			</div>
		);
	}
	const src = `${canvas.url}?v=${canvas.version}`;
	return (
		<div class="canvas-pane">
			<div class="viewer-subbar">
				<span class="canvas-title">{canvas.title ?? "canvas"}</span>
				<span class="canvas-version">v{canvas.version}</span>
				{canvas.path && (
					<span class="canvas-path" title={canvas.path}>
						{canvas.path.split("/").pop()}
					</span>
				)}
				<span class="spacer" />
				<a class="btn-ghost" href={src} target="_blank" rel="noopener noreferrer" title="Open in a new tab">
					↗
				</a>
			</div>
			<iframe
				class="canvas-frame"
				src={src}
				sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"
				title={canvas.title ?? "canvas"}
			/>
		</div>
	);
}

/** Needs only the session's identity and cwd, so it renders before the session's snapshot arrives. */
export function Board({ sessionId, cwd, canvas, hidden }: { sessionId: string; cwd: string; canvas: CanvasInfo | null | undefined; hidden: boolean }) {
	useApp();
	const board = app.board(sessionId, cwd);
	const shown = useRef(false);
	useEffect(() => {
		if (!hidden && board.tab === "canvas" && board.canvasBadge) {
			board.canvasBadge = false;
			app.touch();
		}
	}, [hidden, board, board.tab, board.canvasBadge]);
	// Keep an existing preview mounted, but don't start a hidden session's first fetch or conversion.
	if (hidden && !shown.current) return null;
	shown.current = true;
	return (
		<div class="board">
			<div class="board-tabs">
				<button type="button" class="btn-ghost sidebar-toggle-btn board-toggle-btn" title="Collapse board" aria-label="Collapse board" onClick={() => app.setBoardCollapsed(true)}>
					›
				</button>
				{TABS.map(tab => (
					<button key={tab.id} class={`board-tab ${board.tab === tab.id ? "active" : ""}`} onClick={() => app.setBoardTab(tab.id)}>
						{tab.label}
						{tab.id === "canvas" && board.canvasBadge && <span class="tab-badge" />}
					</button>
				))}
			</div>
			<div class="board-body">
				{board.tab === "canvas" && <CanvasPane canvas={canvas} />}
				{board.tab === "files" && <FilesPane board={board} cwd={cwd} />}
				{board.tab === "git" && <GitPane key={cwd} cwd={cwd} />}
				{board.tab === "viewer" && <Viewer target={board.viewer} cwd={cwd} />}
			</div>
		</div>
	);
}
