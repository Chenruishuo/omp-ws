// New-session dialog: cwd suggestions, launch overrides, and past conversations.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { CreateSessionRequest, DirSuggestResponse, OmpSessionInfo, PresetsResponse } from "../../src/shared/protocol.ts";
import { api } from "../lib/api.ts";
import { app } from "../lib/store.ts";

const THINKING_LEVELS = ["", "off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"];
const DIR_CACHE_TTL_MS = 10_000;
const DIR_CACHE_MAX = 100;
const dirCache = new Map<string, { at: number; data: DirSuggestResponse }>();

function putDirCache(key: string, data: DirSuggestResponse): void {
	const now = Date.now();
	dirCache.delete(key);
	dirCache.set(key, { at: now, data });
	if (dirCache.size > DIR_CACHE_MAX) {
		for (const [k, v] of dirCache) {
			if (now - v.at >= DIR_CACHE_TTL_MS || dirCache.size > DIR_CACHE_MAX) dirCache.delete(k);
			if (dirCache.size <= DIR_CACHE_MAX) break;
		}
	}
}
function ago(mtimeMs: number): string {
	const mins = Math.max(0, Math.round((Date.now() - mtimeMs) / 60_000));
	if (mins < 60) return `${mins}m ago`;
	if (mins < 60 * 24) return `${Math.round(mins / 60)}h ago`;
	return `${Math.round(mins / (60 * 24))}d ago`;
}

export function NewSessionDialog({ resumeOnly }: { resumeOnly: boolean }) {
	const initialInput = useRef<HTMLInputElement>(null);
	useLayoutEffect(() => { initialInput.current?.focus(); }, [resumeOnly]);
	const [presets, setPresets] = useState<PresetsResponse | null>(null);
	const [cwd, setCwd] = useState("");
	const [preset, setPreset] = useState("");
	const [model, setModel] = useState("");
	const [thinking, setThinking] = useState("");
	const [resume, setResume] = useState("");
	const [past, setPast] = useState<OmpSessionInfo[]>([]);
	const [listingStatus, setListingStatus] = useState("Loading past conversations…");
	const [filter, setFilter] = useState("");
	const [dirMenuMode, setDirMenuMode] = useState<"browse" | "recent" | null>(null);
	const [dirResult, setDirResult] = useState<{ query: string; data: DirSuggestResponse } | null>(null);
	const [dirError, setDirError] = useState("");
	const [dirLoading, setDirLoading] = useState(false);
	const [dirIndex, setDirIndex] = useState(-1);
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const cwdFieldRef = useRef<HTMLDivElement>(null);
	const cwdListRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		void api.ompSessions().then(sessions => {
			setPast(sessions);
			setListingStatus(sessions.length ? "" : "No past conversations available.");
		}, err => setListingStatus(`Could not list past conversations: ${err instanceof Error ? err.message : String(err)}`));
		void api.presets().then(
			p => {
				setPresets(p);
				setCwd(prev => prev || p.recentCwds[0] || p.home);
			},
			() => { setPresets({ presets: [], recentCwds: [], home: "~" }); setError("Could not load presets or recent directories."); },
		);
	}, []);

	const currentQuery = cwd.trim() ? cwd : presets?.home || "~";
	const dirSuggest = dirResult?.query === currentQuery ? dirResult.data : null;

	useEffect(() => {
		if (dirMenuMode !== "browse") return;
		const query = currentQuery;
		const cached = dirCache.get(query);
		if (cached && Date.now() - cached.at < DIR_CACHE_TTL_MS) {
			setDirResult({ query, data: cached.data });
			setDirError("");
			setDirLoading(false);
			setDirIndex(-1);
			return;
		}
		const ac = new AbortController();
		setDirLoading(true);
		setDirError("");
		setDirIndex(-1);
		const timer = setTimeout(() => {
			void api.fsDirs(query, 60, ac.signal).then(
				data => {
					if (ac.signal.aborted) return;
					putDirCache(query, data);
					setDirResult({ query, data });
					setDirError("");
					setDirLoading(false);
					setDirIndex(-1);
				},
				err => {
					if (ac.signal.aborted) return;
					setDirResult(null);
					setDirError(err instanceof Error ? err.message : String(err));
					setDirLoading(false);
					setDirIndex(-1);
				},
			);
		}, 45);
		return () => {
			clearTimeout(timer);
			ac.abort();
		};
	}, [currentQuery, dirMenuMode]);

	useEffect(() => {
		if (dirIndex < 0) return;
		const el = cwdListRef.current?.querySelector<HTMLElement>(`[data-dir-idx="${dirIndex}"]`);
		el?.scrollIntoView({ block: "nearest" });
	}, [dirIndex]);

	const close = () => app.setModal(null);

	const create = async () => {
		if (busy) return;
		setBusy(true);
		setError("");
		const req: CreateSessionRequest = {
			cwd: cwd.trim() ? cwd : presets?.home || "~",
			...(preset ? { preset } : {}),
			...(model.trim() ? { model: model.trim() } : {}),
			...(thinking ? { thinkingLevel: thinking } : {}),
			...(resume.trim() ? { resumeSessionId: resume.trim() } : {}),
			...(name.trim() ? { name: name.trim() } : {}),
		};
		try {
			const summary = await api.createSession(req);
			close();
			await app.refreshSessions();
			app.selectSession(summary.id);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const selectedPreset = presets?.presets.find(p => p.name === preset);

	const needle = filter.trim().toLowerCase();
	const shown = needle ? past.filter(s => `${s.title} ${s.cwd} ${s.id}`.toLowerCase().includes(needle)) : past;
	const recentDirs = [...new Set([...(presets?.recentCwds ?? []), ...(presets?.home ? [presets.home] : [])])];
	const browseDirs = dirSuggest?.dirs ?? [];
	const activeList = dirMenuMode === "recent" ? recentDirs.map(path => ({ name: path, path })) : browseDirs;

	const pickDir = (path: string, keepBrowsing: boolean) => {
		setCwd(path);
		setDirIndex(-1);
		if (!keepBrowsing) setDirMenuMode(null);
		else setDirMenuMode("browse");
	};

	const onCwdKeyDown = (e: KeyboardEvent) => {
		if (e.isComposing || e.keyCode === 229) return;
		if (e.key === "ArrowDown") {
			if (!dirMenuMode) {
				e.preventDefault();
				setDirMenuMode("browse");
				return;
			}
			if (activeList.length > 0) {
				e.preventDefault();
				setDirIndex(i => (i + 1) % activeList.length);
			}
			return;
		}
		if (e.key === "ArrowUp" && dirMenuMode && activeList.length > 0) {
			e.preventDefault();
			setDirIndex(i => (i <= 0 ? activeList.length - 1 : i - 1));
			return;
		}
		if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && dirMenuMode === "browse" && browseDirs.length > 0) {
			e.preventDefault();
			const target = browseDirs[dirIndex >= 0 ? dirIndex : 0];
			if (target) pickDir(target.path, true);
			return;
		}
		if (e.key === "Enter") {
			if (dirMenuMode && dirIndex >= 0 && activeList[dirIndex]) {
				e.preventDefault();
				pickDir(activeList[dirIndex]!.path, dirMenuMode === "browse");
				return;
			}
			if (!busy && (cwd.trim() || presets) && (!resumeOnly || resume.trim())) {
				e.preventDefault();
				void create();
			}
		}
	};

	return (
		<div class="overlay" onClick={e => !busy && e.target === e.currentTarget && close()} onKeyDown={e => {
			if (!busy && e.key === "Escape" && !e.isComposing) {
				e.stopPropagation();
				if (dirMenuMode) setDirMenuMode(null); else close();
			}
		}}>
			<div class="dialog new-session-dialog" role="dialog" aria-modal="true" aria-label={resumeOnly ? "Resume session" : "New session"}>
				<div class="dialog-title">{resumeOnly ? "Resume a past conversation" : "New session"}</div>
				<div class="session-fields">
				<div
					class="field cwd-field"
					ref={cwdFieldRef}
					onFocusOut={e => {
						const next = e.relatedTarget as Node | null;
						if (!next || !cwdFieldRef.current?.contains(next)) setDirMenuMode(null);
					}}
				>
					<label for="new-session-cwd">Working directory</label>
					<div class="cwd-wrap">
						<input
							id="new-session-cwd"
							value={cwd}
							ref={resumeOnly ? undefined : initialInput}
							autoComplete="off"
							spellcheck={false}
							onFocus={() => setDirMenuMode("browse")}
							onInput={e => {
								setCwd((e.target as HTMLInputElement).value);
								setDirMenuMode("browse");
							}}
							onKeyDown={onCwdKeyDown}
							placeholder={presets?.home ?? "~"}
						/>
						{recentDirs.length > 0 && (
							<button
								type="button"
								class={`cwd-toggle ${dirMenuMode === "recent" ? "active" : ""}`}
								title="Recent directories"
								aria-label="Recent directories"
								aria-expanded={dirMenuMode === "recent"}
								onMouseDown={e => e.preventDefault()}
								onClick={() => {
									setDirIndex(-1);
									setDirMenuMode(m => (m === "recent" ? null : "recent"));
								}}
							>
								▾
							</button>
						)}
					</div>
					{dirMenuMode && (
						<div class="cwd-menu" ref={cwdListRef}>
							<div class="cwd-menu-bar">
								{dirMenuMode === "browse" ? (
									<>
										<span class="cwd-menu-path" title={dirSuggest?.base ?? cwd}>
											{dirSuggest ? (
												<>
													<span class={`cwd-badge ${dirSuggest.isDir ? "ok" : ""}`}>{dirSuggest.isDir ? "dir" : "match"}</span>
													<span class="cwd-base-text">{dirSuggest.base}</span>
												</>
											) : dirLoading ? "Scanning…" : "Subfolders"}
										</span>
										<div class="cwd-menu-actions">
											{dirSuggest?.parent && (
												<button
													type="button"
													class="cwd-bar-btn"
													title={`Go up to ${dirSuggest.parent}`}
													onMouseDown={e => e.preventDefault()}
													onClick={() => pickDir(dirSuggest.parent!, true)}
												>
													↑ ..
												</button>
											)}
											{recentDirs.length > 0 && (
												<button
													type="button"
													class="cwd-bar-btn"
													onMouseDown={e => e.preventDefault()}
													onClick={() => {
														setDirIndex(-1);
														setDirMenuMode("recent");
													}}
												>
													recent ({recentDirs.length})
												</button>
											)}
										</div>
									</>
								) : (
									<>
										<span class="cwd-menu-path">Recent directories</span>
										<button
											type="button"
											class="cwd-bar-btn"
											onMouseDown={e => e.preventDefault()}
											onClick={() => {
												setDirIndex(-1);
												setDirMenuMode("browse");
											}}
										>
											browse subfolders
										</button>
									</>
								)}
							</div>
							<div class="cwd-menu-list">
								{dirMenuMode === "recent" ? (
									recentDirs.map((dir, i) => (
										<button
											key={dir}
											type="button"
											data-dir-idx={i}
											class={`cwd-item${i === dirIndex || cwd === dir ? " selected" : ""}`}
											onMouseDown={e => e.preventDefault()}
											onClick={() => pickDir(dir, false)}
										>
											<span class="cwd-item-icon">◷</span>
											<span class="cwd-item-name">{dir}</span>
										</button>
									))
								) : dirError ? (
									<div class="cwd-empty">{dirError}</div>
								) : browseDirs.length === 0 ? (
									<div class="cwd-empty">
										{dirLoading ? "Loading folders…" : dirSuggest?.isDir ? "No subfolders here." : "No matching subfolders."}
									</div>
								) : (
									browseDirs.map((dir, i) => (
										<button
											key={dir.path}
											type="button"
											data-dir-idx={i}
											class={`cwd-item${i === dirIndex ? " selected" : ""}`}
											title={dir.path}
											onMouseDown={e => e.preventDefault()}
											onClick={() => pickDir(dir.path, true)}
										>
											<span class="cwd-item-icon">▸</span>
											<span class="cwd-item-name">{dir.name}/</span>
										</button>
									))
								)}
							</div>
							{dirMenuMode === "browse" && browseDirs.length > 0 && (
								<div class="cwd-menu-foot">↑↓ select · Tab / click drill down · Enter confirm · Esc close</div>
							)}
						</div>
					)}
				</div>
				<div class="field-row">
					<label class="field">
						<span>Preset</span>
						<select value={preset} onInput={e => setPreset((e.target as HTMLSelectElement).value)}>
							<option value="">(none)</option>
							{(presets?.presets ?? []).map(p => (
								<option key={p.name} value={p.name}>
									{p.name}
									{p.defaultModel ? ` — ${p.defaultModel}` : ""}
								</option>
							))}
						</select>
					</label>
					<label class="field">
						<span>Thinking</span>
						<select value={thinking} onInput={e => setThinking((e.target as HTMLSelectElement).value)}>
							{THINKING_LEVELS.map(level => (
								<option key={level} value={level}>
									{level || "(default)"}
								</option>
							))}
						</select>
					</label>
				</div>
				<label class="field">
					<span>Model override (provider/model)</span>
					<input
						value={model}
						onInput={e => setModel((e.target as HTMLInputElement).value)}
						placeholder={selectedPreset?.defaultModel ?? presets?.defaultModel ?? "provider/model-id"}
					/>
				</label>
				<label class="field">
					<span>Session name (optional)</span>
					<input value={name} onInput={e => setName((e.target as HTMLInputElement).value)} placeholder="auto" />
				</label>
				{listingStatus && <div class="empty-note" role="status">{listingStatus}</div>}
				{(resumeOnly || past.length > 0) && (
					<div class="field">
						<span>Resume a past conversation ({past.length})</span>
						<input
							class="resume-filter"
							aria-label="Search past conversations"
							ref={resumeOnly ? initialInput : undefined}
							value={filter}
							onInput={e => setFilter((e.target as HTMLInputElement).value)}
							placeholder="search title / directory / id"
						/>
						<div class="resume-list">
							{!shown.length && !listingStatus && <div class="empty-note">No matching conversations.</div>}
							{shown.map(s => (
								<button
									key={s.id}
									type="button"
									class={`resume-item${resume.trim() === s.id ? " selected" : ""}`}
									disabled={s.held !== false}
									title={s.held === null ? "Could not verify session ownership" : s.held ? "A running omp process holds this session" : s.id}
									onClick={() => {
										if (resume.trim() === s.id) {
											setResume("");
										} else {
											setResume(s.id);
											setCwd(s.cwd);
										}
									}}
								>
									<span class="resume-title">{s.title || s.id.slice(0, 8)}</span>
									<span class="resume-meta">
										{s.cwd} · {ago(s.mtimeMs)}
										{s.held === null ? " · ownership unknown" : s.held ? " · in use" : ""}
									</span>
								</button>
							))}
						</div>
					</div>
				)}
				<label class="field">
					<span>Resume omp session id{resumeOnly ? "" : " (optional)"}</span>
					<input value={resume} onInput={e => setResume((e.target as HTMLInputElement).value)} placeholder="existing session UUID" />
				</label>
				{error && <div class="form-error">{error}</div>}
				</div>
				<div class="dialog-actions">
					<button class="btn-ghost" disabled={busy} onClick={close}>
						Cancel
					</button>
					<button class="btn-primary" disabled={busy || (!cwd.trim() && !presets) || (resumeOnly && !resume.trim())} onClick={() => void create()}>
						{busy ? "Opening…" : resumeOnly || resume.trim() ? "Resume" : "Create"}
					</button>
				</div>
			</div>
		</div>
	);
}
