// Right board: Canvas | Files | Git | Viewer tabs.
import type { SessionSnapshot } from "../../src/shared/protocol.ts";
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

function CanvasPane({ snapshot }: { snapshot: SessionSnapshot }) {
	const canvas = snapshot.canvas;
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

export function Board({ snapshot }: { snapshot: SessionSnapshot }) {
	useApp();
	const board = app.board(snapshot.summary.id);
	return (
		<div class="board">
			<div class="board-tabs">
				{TABS.map(tab => (
					<button key={tab.id} class={`board-tab ${board.tab === tab.id ? "active" : ""}`} onClick={() => app.setBoardTab(tab.id)}>
						{tab.label}
						{tab.id === "canvas" && board.canvasBadge && <span class="tab-badge" />}
					</button>
				))}
			</div>
			<div class="board-body">
				{board.tab === "canvas" && <CanvasPane snapshot={snapshot} />}
				{board.tab === "files" && <FilesPane board={board} cwd={snapshot.summary.cwd} />}
				{board.tab === "git" && <GitPane cwd={snapshot.summary.cwd} />}
				{board.tab === "viewer" && <Viewer target={board.viewer} cwd={snapshot.summary.cwd} />}
			</div>
		</div>
	);
}
