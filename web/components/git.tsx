// Git tab: status list → per-file diff; "all changes" diff.
import { useEffect, useState } from "preact/hooks";
import type { GitStatus } from "../../src/shared/protocol.ts";
import { api, ApiError } from "../lib/api.ts";
import { cacheGeneration, gitStatuses, LISTING_CACHE_MAX_ROWS } from "../lib/listing-cache.ts";
import { app } from "../lib/store.ts";

function codeClass(code: string): string {
	if (code === "?") return "gc-new";
	if (code === "A") return "gc-add";
	if (code === "D") return "gc-del";
	if (code === "M" || code === "R") return "gc-mod";
	return "";
}

export function GitPane({ cwd }: { cwd: string }) {
	const [status, setStatus] = useState<GitStatus | null>(() => gitStatuses.get(cwd) ?? null);
	const [error, setError] = useState("");
	const [seq, setSeq] = useState(0);

	useEffect(() => {
		let cancelled = false;
		const since = cacheGeneration();
		api.gitStatus(cwd).then(
			data => {
				if (cancelled) return;
				if (data.files.length <= LISTING_CACHE_MAX_ROWS) gitStatuses.set(cwd, data, since);
				else gitStatuses.delete(cwd);
				setStatus(data);
				setError("");
			},
			err => {
				if (cancelled) return;
				gitStatuses.delete(cwd);
				setStatus(null);
				setError(err instanceof ApiError && err.status === 404 ? "Not a git repository." : String(err instanceof Error ? err.message : err));
			},
		);
		return () => {
			cancelled = true;
		};
	}, [cwd, seq]);

	return (
		<div class="git-pane">
			<div class="files-bar">
				<span class="git-branch" title={status?.head ?? ""}>
					{status?.branch ?? "git"}
				</span>
				<button class="btn-ghost" title="Refresh" onClick={() => setSeq(v => v + 1)}>
					↻
				</button>
				<span class="spacer" />
				<button class="btn-ghost" disabled={!status || status.files.length === 0} onClick={() => app.openViewer({ type: "diff", rev: "HEAD" })}>
					all changes
				</button>
			</div>
			{error && <div class="empty-note">{error}</div>}
			<div class="files-list">
				{status?.files.map(file => (
					<button key={file.path} class="file-row" onClick={() => {
						const path = `${status.root}/${file.path}`;
						app.openViewer(file.index === "?" ? { type: "file", path } : { type: "diff", rev: "HEAD", path });
					}}>
						<span class={`git-code ${codeClass(file.index.trim() || file.worktree.trim())}`}>
							{(file.index + file.worktree).replace(/ /g, "·")}
						</span>
						<span class="file-name">{file.path}</span>
					</button>
				))}
				{status && status.files.length === 0 && <div class="empty-note">Working tree clean.</div>}
			</div>
		</div>
	);
}
