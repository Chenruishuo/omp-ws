// Files tab: directory browser rooted at the session cwd.
import { useEffect, useState } from "preact/hooks";
import type { DirListing } from "../../src/shared/protocol.ts";
import { api, rawUrl } from "../lib/api.ts";
import { isImagePath } from "../lib/lang.ts";
import { cacheGeneration, dirListings, LISTING_CACHE_MAX_ROWS } from "../lib/listing-cache.ts";
import { formatRelativeRef } from "../lib/mention.ts";
import type { BoardState } from "../lib/store.ts";
import { app } from "../lib/store.ts";
import { fmtBytes, relAge } from "../lib/time.ts";
export function FilesPane({ board, cwd }: { board: BoardState; cwd: string }) {
	const path = board.filesPath ?? cwd;
	const [listing, setListing] = useState<DirListing | null>(() => dirListings.get(path) ?? null);
	const [error, setError] = useState("");

	useEffect(() => {
		let cancelled = false;
		setError("");
		// Show the last listing of this directory while the fresh one loads.
		setListing(dirListings.get(path) ?? null);
		const since = cacheGeneration();
		api.fsList(path).then(
			data => {
				// A superseded request must not overwrite the newer answer in the cache either.
				if (cancelled) return;
				if (data.entries.length <= LISTING_CACHE_MAX_ROWS) dirListings.set(path, data, since);
				else dirListings.delete(path);
				setListing(data);
			},
			err => {
				if (cancelled) return;
				// Never leave last time's entries clickable next to an error about this directory.
				dirListings.delete(path);
				setListing(null);
				setError(err instanceof Error ? err.message : String(err));
			},
		);
		return () => {
			cancelled = true;
		};
	}, [path]);

	const navigate = (dir: string) => {
		board.filesPath = dir;
		app.touch();
	};

	const parts = path.split("/").filter(Boolean);
	const entries = (listing?.path === path ? listing.entries : []).filter(e => board.showHidden || !e.name.startsWith("."));

	return (
		<div class="files-pane">
			<div class="files-bar">
				<button class="btn-ghost" title="Up" disabled={parts.length === 0} onClick={() => navigate(`/${parts.slice(0, -1).join("/")}`)}>
					↑
				</button>
				<div class="breadcrumbs">
					<button class="crumb" onClick={() => navigate("/")}>/</button>
					{parts.map((part, i) => (
						<button key={i} class="crumb" onClick={() => navigate(`/${parts.slice(0, i + 1).join("/")}`)}>
							{part}/
						</button>
					))}
				</div>
				<button class="btn-ghost" title="Session cwd" onClick={() => navigate(cwd)}>
					⌂
				</button>
				<button
					class={`btn-toggle ${board.showHidden ? "on" : ""}`}
					title="Show hidden files"
					onClick={() => {
						board.showHidden = !board.showHidden;
						app.touch();
					}}
				>
					.*
				</button>
			</div>
			{error && <div class="form-error">{error}</div>}
			<div class="files-list">
				{entries.map(entry => {
					const full = `${path.replace(/\/+$/, "")}/${entry.name}`;
					const isDir = entry.kind === "dir";
					const refPath = formatRelativeRef(full, cwd, isDir);
					return (
						<div key={entry.name} class={`file-row fk-${entry.kind}`}>
							<button class="file-main" onClick={() => (isDir ? navigate(full) : app.openViewer({ type: "file", path: full }))}>
								<span class="file-icon">{isDir ? "▸" : isImagePath(entry.name) ? "◱" : "·"}</span>
								<span class="file-name">{entry.name}{isDir ? "/" : ""}</span>
								{!isDir && <span class="file-size">{fmtBytes(entry.size)}</span>}
								<span class="file-age">{relAge(entry.mtimeMs)}</span>
							</button>
							<button
								type="button"
								class="file-ref"
								title={`Insert @${refPath} into prompt`}
								aria-label={`Insert ${refPath} into prompt`}
								onClick={() => app.insertReference(refPath)}
							>
								@
							</button>
							{!isDir && (
								<a class="file-dl" href={rawUrl(full, false, true)} title={`Download ${entry.name}`} aria-label={`Download ${entry.name}`}>
									⤓
								</a>
							)}
						</div>
					);
				})}
				{listing && entries.length === 0 && <div class="empty-note">Empty directory.</div>}
			</div>
		</div>
	);
}
