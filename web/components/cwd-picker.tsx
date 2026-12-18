// Shared working-directory picker: subfolder suggestions, recents, and inline folder creation.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { DirSuggestResponse } from "../../src/shared/protocol.ts";
import { api } from "../lib/api.ts";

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

export function CwdPicker(props: {
	id: string;
	value: string;
	onChange: (path: string) => void;
	/** Enter pressed on the path input while no suggestion is highlighted. */
	onEnter?: () => void;
	label?: string;
	placeholder?: string;
	recentDirs: string[];
	onCreating: (active: boolean) => void;
	inputRef?: { current: HTMLInputElement | null };
	disabled?: boolean;
}) {
	const { id, value, onChange, onEnter, label = "Working directory", placeholder = "~", disabled = false } = props;
	const listRef = useRef<HTMLDivElement>(null);
	const [menuMode, setMenuMode] = useState<"browse" | "recent" | null>(null);
	const [dirResult, setDirResult] = useState<{ query: string; data: DirSuggestResponse } | null>(null);
	const [dirError, setDirError] = useState("");
	const [dirLoading, setDirLoading] = useState(false);
	const [dirIndex, setDirIndex] = useState(-1);
	const [creating, setCreating] = useState(false);
	const [createName, setCreateName] = useState("");
	const [createBusy, setCreateBusy] = useState(false);
	const [createError, setCreateError] = useState("");
	const { recentDirs, onCreating } = props;
	const nameInput = useRef<HTMLInputElement>(null);
	useLayoutEffect(() => {
		if (creating) {
			nameInput.current?.focus();
			nameInput.current?.select();
		}
	}, [creating]);
	const pathInput = useRef<HTMLInputElement>(null);
	const inputRef = props.inputRef ?? pathInput;

	const currentQuery = value.trim() ? value : placeholder;
	const dirSuggest = dirResult?.query === currentQuery ? dirResult.data : null;

	useEffect(() => {
		if (menuMode !== "browse") return;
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
	}, [currentQuery, menuMode]);

	useEffect(() => {
		if (dirIndex < 0) return;
		const el = listRef.current?.querySelector<HTMLElement>(`[data-dir-idx="${dirIndex}"]`);
		el?.scrollIntoView({ block: "nearest" });
	}, [dirIndex]);

	const browseDirs = dirSuggest?.dirs ?? [];
	const activeList = menuMode === "recent" ? recentDirs.map(path => ({ name: path, path })) : browseDirs;
	/** Directory that listing is inside: the resolved path if it is a directory, else its parent. */
	const browseParent = dirSuggest?.base;

	const cancelCreate = () => {
		setCreating(false);
		onCreating(false);
		setCreateName("");
		setCreateError("");
		setCreateBusy(false);
	};

	const pickDir = (path: string, keepBrowsing: boolean) => {
		onChange(path);
		setDirIndex(-1);
		cancelCreate();
		setMenuMode(keepBrowsing ? "browse" : null);
	};

	const submitCreate = async () => {
		if (createBusy || !browseParent) return;
		const name = createName.trim();
		if (!name) { setCreateError("Folder name is required."); return; }
		if (name === "." || name === ".." || name.includes("/")) {
			setCreateError("Folder name must be a single name without slashes.");
			return;
		}
		setCreateBusy(true);
		setCreateError("");
		try {
			const { path } = await api.fsMkdir(browseParent, name);
			dirCache.clear(); // The same directory can appear under several path prefixes or ~.
			// A typed missing path can become a real directory without changing the query.
			setDirResult({ query: path, data: { base: path, resolved: path, parent: browseParent, isDir: true, dirs: [] } });
			pickDir(path, true);
			inputRef.current?.focus();
		} catch (err) {
			setCreateError(err instanceof Error ? err.message : String(err));
		} finally {
			setCreateBusy(false);
		}
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (e.isComposing || e.keyCode === 229 || createBusy) return;
		if (e.key === "Escape") {
			if (menuMode) {
				e.preventDefault();
				e.stopPropagation();
				if (creating) cancelCreate();
				else setMenuMode(null);
			}
			return;
		}
		if (e.key === "ArrowDown") {
			if (!menuMode) {
				e.preventDefault();
				setMenuMode("browse");
				return;
			}
			if (activeList.length > 0) {
				e.preventDefault();
				setDirIndex(i => (i + 1) % activeList.length);
			}
			return;
		}
		if (e.key === "ArrowUp" && menuMode && activeList.length > 0) {
			e.preventDefault();
			setDirIndex(i => (i <= 0 ? activeList.length - 1 : i - 1));
			return;
		}
		if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && menuMode === "browse" && browseDirs.length > 0) {
			e.preventDefault();
			const target = browseDirs[dirIndex >= 0 ? dirIndex : 0];
			if (target) pickDir(target.path, true);
			return;
		}
		if (e.key === "Enter") {
			if (menuMode && dirIndex >= 0 && activeList[dirIndex]) {
				e.preventDefault();
				pickDir(activeList[dirIndex]!.path, menuMode === "browse");
				return;
			}
			if (onEnter) {
				e.preventDefault();
				onEnter();
			}
		}
	};

	return (
		// Keep the inline list stable between pointerdown and click on the dialog actions.
		<div class="field cwd-field">
			<label for={id}>{label}</label>
			<div class="cwd-wrap">
				<input
					id={id}
					value={value}
					ref={inputRef}
					readOnly={creating}
					autoComplete="off"
					spellcheck={false}
					disabled={disabled}
					onFocus={() => setMenuMode("browse")}
					onInput={e => {
						onChange((e.target as HTMLInputElement).value);
						setMenuMode("browse");
					}}
					onKeyDown={onKeyDown}
					placeholder={placeholder}
				/>
				{recentDirs.length > 0 && (
					<button
						type="button"
						class={`cwd-toggle ${menuMode === "recent" ? "active" : ""}`}
						title="Recent directories"
						aria-label="Recent directories"
						aria-expanded={menuMode === "recent"}
						disabled={disabled || createBusy}
						onMouseDown={e => e.preventDefault()}
						onClick={() => {
							setDirIndex(-1);
							cancelCreate();
							setMenuMode(m => (m === "recent" ? null : "recent"));
						}}
					>
						▾
					</button>
				)}
			</div>
			{menuMode && (
				<div class="cwd-menu" ref={listRef}>
					<div class="cwd-menu-bar">
						{menuMode === "browse" ? (
							<>
								<span class="cwd-menu-path" title={dirSuggest?.base ?? value}>
									{dirSuggest ? (
										<>
											<span class={`cwd-badge ${dirSuggest.isDir ? "ok" : ""}`}>{dirSuggest.isDir ? "dir" : "match"}</span>
											<span class="cwd-base-text">{dirSuggest.base}</span>
										</>
									) : dirLoading ? "Scanning…" : "Subfolders"}
								</span>
								<div class="cwd-menu-actions">
									{dirSuggest && browseParent && !creating && (
										<button
											type="button"
											class="cwd-bar-btn"
											title={`Create a new folder in ${browseParent}`}
											disabled={disabled || createBusy}
											onMouseDown={e => e.preventDefault()}
											onClick={() => {
												setDirIndex(-1);
												setCreateError("");
												setCreateName(dirSuggest.isDir ? "" : dirSuggest.resolved.split("/").pop() ?? "");
												setCreating(true);
												onCreating(true);
											}}
										>
											+ folder
										</button>
									)}
									{dirSuggest?.parent && (
										<button
											type="button"
											class="cwd-bar-btn"
											title={`Go up to ${dirSuggest.parent}`}
											disabled={disabled || createBusy}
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
											disabled={disabled || createBusy}
											onMouseDown={e => e.preventDefault()}
											onClick={() => {
												setDirIndex(-1);
												cancelCreate();
												setMenuMode("recent");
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
									disabled={disabled}
									onMouseDown={e => e.preventDefault()}
									onClick={() => {
										setDirIndex(-1);
										cancelCreate();
										setMenuMode("browse");
									}}
								>
									browse subfolders
								</button>
							</>
						)}
					</div>
					{creating && menuMode === "browse" && (
						<div class="cwd-new">
							<div class="cwd-new-row">
								<input
									class="cwd-new-input"
									aria-label="New folder name"
									value={createName}
									ref={nameInput}
									readOnly={createBusy}
									placeholder={`New folder in ${browseParent ?? "current directory"}`}
									onInput={e => {
										setCreateName((e.target as HTMLInputElement).value);
										if (createError) setCreateError("");
									}}
									onKeyDown={e => {
										if (e.isComposing || e.keyCode === 229) return;
										e.stopPropagation();
										if (e.key === "Enter") {
											e.preventDefault();
											void submitCreate();
										} else if (e.key === "Escape" && !createBusy) {
											e.preventDefault();
											cancelCreate();
											inputRef.current?.focus();
										}
									}}
								/>
								<button
									type="button"
									class="cwd-bar-btn"
									disabled={disabled || createBusy || !createName.trim()}
									onMouseDown={e => e.preventDefault()}
									onClick={() => void submitCreate()}
								>
									{createBusy ? "Creating…" : "Create"}
								</button>
								<button
									type="button"
									class="cwd-bar-btn"
									disabled={createBusy}
									onMouseDown={e => e.preventDefault()}
									onClick={() => {
										cancelCreate();
										inputRef.current?.focus();
									}}
								>
									Cancel
								</button>
							</div>
							{createError && <div class="cwd-new-error" role="alert">{createError}</div>}
						</div>
					)}
					<div class="cwd-menu-list">
						{menuMode === "recent" ? (
							recentDirs.map((dir, i) => (
								<button
									key={dir}
									disabled={disabled || createBusy}
									type="button"
									data-dir-idx={i}
									class={`cwd-item${i === dirIndex || value === dir ? " selected" : ""}`}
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
									disabled={disabled || createBusy}
									onMouseDown={e => e.preventDefault()}
									onClick={() => pickDir(dir.path, true)}
								>
									<span class="cwd-item-icon">▸</span>
									<span class="cwd-item-name">{dir.name}/</span>
								</button>
							))
						)}
					</div>
					{menuMode === "browse" && browseDirs.length > 0 && (
						<div class="cwd-menu-foot">↑↓ select · Tab / click drill down · Esc close</div>
					)}
				</div>
			)}
		</div>
	);
}
