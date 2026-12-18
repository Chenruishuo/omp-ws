// Viewer tab: text (line numbers, jump/highlight), Markdown (rendered/source),
// images, HTML render, PDFs and office documents (via pdf.js), unified diffs — all with "Insert into chat".
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { FileContent, GitDiff } from "../../src/shared/protocol.ts";
import { api, ApiError, previewUrl, rawUrl } from "../lib/api.ts";
import { cacheGeneration, fileContents, gitDiffs, VIEWER_CACHE_MAX_CHARS } from "../lib/listing-cache.ts";
import { isHtmlPath, isImagePath, isMarkdownPath, languageForPath } from "../lib/lang.ts";
import { highlightCode } from "../lib/markdown.ts";
import { parseUnifiedDiff } from "../lib/diff.ts";
import type { DiffFile } from "../lib/diff.ts";
import { app, type ViewerTarget } from "../lib/store.ts";
import { fencedBlock, InsertButton } from "./insert.tsx";
import { Md } from "./markdown.tsx";
import { PdfView } from "./pdf-view.tsx";

/** Keep in sync with `--code-lh` in styles.css. */
const LINE_H = 20;

type FileTarget = Extract<ViewerTarget, { type: "file" }>;

function TextView({ text, language, target }: { text: string; language: string; target: FileTarget }) {
	const { path, line, endLine } = target;
	const scrollRef = useRef<HTMLDivElement>(null);
	const [jump, setJump] = useState("");
	const [mark, setMark] = useState<{ from: number; to: number } | null>(line !== undefined ? { from: line, to: endLine ?? line } : null);
	const html = useMemo(() => highlightCode(text, language || undefined), [text, language]);
	const lineCount = useMemo(() => text.split("\n").length, [text]);

	useEffect(() => {
		setMark(line !== undefined ? { from: line, to: endLine ?? line } : null);
		if (line !== undefined) {
			requestAnimationFrame(() => {
				scrollRef.current?.scrollTo({ top: Math.max(0, (line - 1) * LINE_H - 120) });
			});
		}
		// A second click on the same link is a new jump, unlike merely revealing the panel.
	}, [target]);

	const doJump = () => {
		const m = jump.match(/^L?(\d+)(?:-L?(\d+))?$/);
		if (!m?.[1]) return;
		const from = Number(m[1]);
		const to = m[2] !== undefined ? Number(m[2]) : from;
		setMark({ from, to });
		scrollRef.current?.scrollTo({ top: Math.max(0, (from - 1) * LINE_H - 120), behavior: "smooth" });
	};

	return (
		<div class="textview-wrap">
			<div class="viewer-subbar">
				<input
					class="jump-input"
					placeholder="go to line (L10 or 10-20)"
					value={jump}
					onInput={e => setJump((e.target as HTMLInputElement).value)}
					onKeyDown={e => e.key === "Enter" && doJump()}
				/>
			</div>
			<div ref={scrollRef} class="textview">
				<div class="code-cols">
					<div class="gutter" aria-hidden="true">
						{Array.from({ length: lineCount }, (_, i) => (
							<span key={i} class={mark && i + 1 >= mark.from && i + 1 <= mark.to ? "gutter-mark" : ""}>
								{i + 1}
							</span>
						))}
					</div>
					<div class="code-body">
						{mark && (
							<div
								class="line-mark"
								style={{ top: `${(mark.from - 1) * LINE_H}px`, height: `${(mark.to - mark.from + 1) * LINE_H}px` }}
							/>
						)}
						{/* eslint-disable-next-line react/no-danger */}
						<pre class="code-pre"><code class="hljs" dangerouslySetInnerHTML={{ __html: html }} /></pre>
					</div>
				</div>
				<InsertButton
					containerRef={scrollRef}
					contentSelector=".code-pre"
					makeBlock={sel => fencedBlock(`${path}:${sel.startLine}-${sel.endLine}`, sel.text, languageForPath(path))}
				/>
			</div>
		</div>
	);
}

/** Distinct id per fetched object: content-version keys for views whose selection must not outlive the text. */
const versions = new WeakMap<object, number>();
let nextVersion = 0;
function versionOf(value: object): number {
	let v = versions.get(value);
	if (v === undefined) versions.set(value, (v = ++nextVersion));
	return v;
}

function FileView({ target, cwd }: { target: FileTarget; cwd: string }) {
	const { path } = target;
	const [content, setContent] = useState<FileContent | null>(() => fileContents.get(path) ?? null);
	const [error, setError] = useState("");
	const [mdMode, setMdMode] = useState<"rendered" | "source">(target.line === undefined ? "rendered" : "source");
	const [htmlMode, setHtmlMode] = useState<"source" | "render">("source");

	// The text's identity, not the fetch's: TextView remounts (dropping selection and scroll) only when the shown text changes.
	const textVersion = useMemo(() => ++nextVersion, [content?.text]);

	useEffect(() => {
		if (target.line !== undefined) setMdMode("source");
	}, [target]);

	// Open the requested file first. Only a 404 needs classification: fs/read also
	// returns 404 for directories, including those linked without a trailing slash.
	useEffect(() => {
		let cancelled = false;
		setError("");
		const since = cacheGeneration();
		api.fsRead(path).then(
			data => {
				if (cancelled) return;
				if ((data.text?.length ?? 0) <= VIEWER_CACHE_MAX_CHARS) fileContents.set(path, data, since);
				else fileContents.delete(path);
				setContent(data);
			},
			async err => {
				if (cancelled) return;
				fileContents.delete(path);
				if (err instanceof ApiError && err.status === 404) {
					let directory = false;
					try {
						directory = (await api.fsDirs(path, 1)).isDir;
					} catch (lookup) {
						// The parent may itself be the duplicated, non-existent component.
						if (!(lookup instanceof ApiError && lookup.status === 404 && /\bENOENT\b/.test(lookup.message))) {
							if (!cancelled) setError(lookup instanceof Error ? lookup.message : String(lookup));
							return;
						}
					}
					if (cancelled || app.resolveViewerPath(target, directory)) return;
				}
				setError(err instanceof Error ? err.message : String(err));
			},
		);
		return () => {
			cancelled = true;
		};
	}, [target]);

	if (error) return <div class="empty-note">⚠ {error}</div>;
	if (!content || content.path !== path) {
		return (
			<div class="drawer-loading">
				<span class="spinner" />
			</div>
		);
	}
	if (content.kind === "image" || isImagePath(path)) {
		return (
			<div class="file-view">
				<div class="viewer-subbar">
					<a class="btn-ghost viewer-dl" href={rawUrl(path, false, true)} title={`Download ${path}`}>
						⤓ download
					</a>
				</div>
				<div class="image-view"><img src={rawUrl(path, /\.svg$/i.test(path))} alt={path} /></div>
			</div>
		);
	}
	if (content.kind === "pdf") return <PdfView url={rawUrl(path)} downloadHref={rawUrl(path, false, true)} />;
	if (content.kind === "document") {
		return <PdfView url={previewUrl(path)} downloadHref={rawUrl(path, false, true)} note="converted with LibreOffice" />;
	}
	if (content.kind === "binary" || content.text === undefined) {
		return (
			<div class="empty-note">
				Binary file · <a href={rawUrl(path, false, true)}>download</a>
			</div>
		);
	}


	const markdown = isMarkdownPath(path);
	const html = isHtmlPath(path);
	const dir = path.slice(0, path.lastIndexOf("/")) || "/";

	return (
		<div class="file-view">
			<div class="viewer-subbar">
					{markdown && (
						<>
							<button class={`btn-toggle ${mdMode === "rendered" ? "on" : ""}`} onClick={() => setMdMode("rendered")}>
								rendered
							</button>
							<button class={`btn-toggle ${mdMode === "source" ? "on" : ""}`} onClick={() => setMdMode("source")}>
								source
							</button>
						</>
					)}
					{html && (
						<>
							<button class={`btn-toggle ${htmlMode === "source" ? "on" : ""}`} onClick={() => setHtmlMode("source")}>
								source
							</button>
							<button class={`btn-toggle ${htmlMode === "render" ? "on" : ""}`} onClick={() => setHtmlMode("render")}>
								render
							</button>
						</>
					)}
				{content.truncated && <span class="trunc-note">truncated · <a href={rawUrl(path)} target="_blank" rel="noopener noreferrer">raw</a></span>}
				<a class="btn-ghost viewer-dl" href={rawUrl(path, false, true)} title={`Download ${path}`}>
					⤓ download
				</a>
			</div>
			{markdown && mdMode === "rendered" ? (
				<div class="md-preview">
					<Md text={content.text} cwd={dir} mode="viewer" />
				</div>
			) : html && htmlMode === "render" ? (
				<iframe class="html-frame" src={rawUrl(path, true)} sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads" title={path} />
			) : (
				<TextView
					key={textVersion}
					text={content.text}
					language={content.language ?? languageForPath(path)}
					target={target}
				/>
			)}
		</div>
	);
}

function DiffFileSection({ file }: { file: DiffFile }) {
	const [open, setOpen] = useState(true);
	return (
		<div class="diff-file">
			<button class="diff-file-head" onClick={() => setOpen(v => !v)}>
				<span class="tool-caret">{open ? "▾" : "▸"}</span>
				<span class="diff-path">{file.path || file.newPath || file.oldPath}</span>
				<span class="diff-stat">
					<span class="plus">+{file.adds}</span> <span class="minus">−{file.dels}</span>
				</span>
			</button>
			{open &&
				(file.binary ? (
					<div class="empty-note">binary file</div>
				) : (
					<div class="diff-lines">
						{file.lines.map((dl, i) =>
							dl.kind === "hunk" ? (
								<div key={i} class="diff-line dl-hunk">
									<span class="dno" />
									<span class="dno" />
									<span class="dtext">{dl.text}</span>
								</div>
							) : (
								<div key={i} class={`diff-line dl-${dl.kind}`}>
									<span class="dno">{dl.oldNo ?? ""}</span>
									<span class="dno">{dl.newNo ?? ""}</span>
									<span class="dtext">
										<span class="dsign">{dl.kind === "add" ? "+" : dl.kind === "del" ? "-" : " "}</span>
										{dl.text}
									</span>
								</div>
							),
						)}
					</div>
				))}
		</div>
	);
}

function DiffView({ rev, path, cwd }: { rev: string; path?: string; cwd: string }) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const key = `${cwd}\0${rev}\0${path ?? ""}`;
	const [diff, setDiff] = useState<GitDiff | null>(() => gitDiffs.get(key) ?? null);
	const [error, setError] = useState("");

	useEffect(() => {
		let cancelled = false;
		setDiff(gitDiffs.get(key) ?? null);
		setError("");
		const since = cacheGeneration();
		api.gitDiff(cwd, rev, path).then(
			data => {
				if (cancelled) return;
				if (data.diff.length <= VIEWER_CACHE_MAX_CHARS) gitDiffs.set(key, data, since);
				else gitDiffs.delete(key);
				setDiff(prev => prev && prev.diff === data.diff && prev.label === data.label ? prev : data);
			},
			err => {
				if (cancelled) return;
				gitDiffs.delete(key);
				setError(err instanceof Error ? err.message : String(err));
			},
		);
		return () => {
			cancelled = true;
		};
	}, [key]);
	const files = useMemo(() => (diff ? parseUnifiedDiff(diff.diff) : []), [diff]);

	if (error) return <div class="empty-note">⚠ {error}</div>;
	if (!diff) {
		return (
			<div class="drawer-loading">
				<span class="spinner" />
			</div>
		);
	}
	// Remount on new content: a selection made in the previous text must not be inserted.
	return (
		<div ref={scrollRef} class="diff-view" key={versionOf(diff)}>
			<div class="viewer-subbar">
				<span class="diff-label">{diff.label}</span>
				{diff.truncated && <span class="trunc-note">truncated</span>}
			</div>
			{files.map((file, i) => (
				<DiffFileSection key={`${file.path}-${i}`} file={file} />
			))}
			{files.length === 0 && <div class="empty-note">No changes.</div>}
			<InsertButton
				containerRef={scrollRef}
				contentSelector=".diff-view"
				makeBlock={sel => fencedBlock(`${diff.label}${path ? ` ${path}` : ""}`, sel.text, "diff")}
			/>
		</div>
	);
}

export function Viewer({ target, cwd }: { target: ViewerTarget | null; cwd: string }) {
	if (!target) return <div class="empty-note">Open a file from Files/Git, or follow a link from the chat.</div>;
	if (target.type === "diff") {
		return <DiffView key={`${cwd}\0${target.rev}\0${target.path ?? ""}`} rev={target.rev} {...(target.path !== undefined ? { path: target.path } : {})} cwd={cwd} />;
	}
	return <FileView key={target.path} target={target} cwd={cwd} />;
}
