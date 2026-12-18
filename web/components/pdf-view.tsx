// PDFs, and office documents the server converted to PDF, in the viewer: pdf.js's own viewer component
// (pages rendered as they scroll into view, selectable text, find, zoom). Loaded on first use only.
import { useEffect, useRef, useState } from "preact/hooks";
import type * as PdfjsLib from "pdfjs-dist";
import type * as PdfViewerLib from "pdfjs-dist/web/pdf_viewer.mjs";
import type { EventBus, PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";

interface PdfModules {
	pdfjs: typeof PdfjsLib;
	viewer: typeof PdfViewerLib;
}

/** Worker, viewer CSS, CJK character maps, standard fonts, and image decoders, copied there by the web build. */
const ASSETS = "/pdfjs/";
let modules: Promise<PdfModules> | undefined;

function loadPdf(): Promise<PdfModules> {
	// Dynamic on purpose: ~2 MB loaded only when a PDF is opened, and the viewer module reads
	// `globalThis.pdfjsLib` while it evaluates, so it must load after that global is set.
	modules ??= (async () => {
		const pdfjs = await import("pdfjs-dist");
		pdfjs.GlobalWorkerOptions.workerSrc = `${ASSETS}pdf.worker.js`;
		const viewer = await import("pdfjs-dist/web/pdf_viewer.mjs");
		// Fit width measures the styled page. Don't race the first render against a cold CSS load.
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const link = document.createElement("link");
		link.rel = "stylesheet";
		link.href = `${ASSETS}pdf_viewer.css`;
		link.onload = () => resolve();
		link.onerror = () => { link.remove(); reject(new Error("Could not load the PDF viewer stylesheet.")); };
		document.head.appendChild(link);
		await promise;
		return { pdfjs, viewer };
	})();
	modules.catch(() => { modules = undefined; });
	return modules;
}

// pdf.js discards the HTTP body. Never re-GET a failed preview just to read it: that reruns LibreOffice.
function describeFailure(err: unknown): string {
	if (err && typeof err === "object" && "status" in err && typeof err.status === "number") {
		switch (err.status) {
			case 401: return "Sign in again to open this document.";
			case 404: return "The document no longer exists.";
			case 409: return "The document changed during conversion. Reopen it to try again.";
			case 413: return "This document exceeds the server’s preview size limit.";
			case 422: return "LibreOffice could not open this document. It may be damaged or password-protected.";
			case 503: return "LibreOffice preview is unavailable on the server.";
			case 504: return "LibreOffice timed out converting this document.";
			default: return `The server answered ${err.status}.`;
		}
	}
	return err instanceof Error ? err.message : String(err);
}

interface PdfViewProps { url: string; downloadHref: string; note?: string }

export function PdfView(props: PdfViewProps) {
	return <PdfDocument key={props.url} {...props} />;
}

function PdfDocument({ url, downloadHref, note }: PdfViewProps) {
	const containerRef = useRef<HTMLDivElement>(null);
	const viewerRef = useRef<PDFViewer | null>(null);
	const busRef = useRef<EventBus | null>(null);
	const [fitWidth, setFitWidth] = useState(true);
	const lastQuery = useRef("");
	const [error, setError] = useState("");
	const [ready, setReady] = useState(false);
	const [pages, setPages] = useState(0);
	const [page, setPage] = useState(1);
	const [pageInput, setPageInput] = useState("");
	const [scale, setScale] = useState(1);
	const [query, setQuery] = useState("");
	const [matches, setMatches] = useState<{ current: number; total: number } | null>(null);

	useEffect(() => {
		const controller = new AbortController();
		const { signal } = controller;
		let viewer: PDFViewer | undefined;
		let task: PdfjsLib.PDFDocumentLoadingTask | undefined;
		const dispose = () => {
			if (signal.aborted) return;
			controller.abort();
			viewerRef.current = null;
			busRef.current = null;
			viewer?.setDocument(null);
			void viewer?.l10n?.destroy();
			void task?.destroy().catch(err => console.warn("Could not release PDF worker:", err));
		};
		void (async () => {
			try {
				const { pdfjs, viewer: lib } = await loadPdf();
				const container = containerRef.current;
				if (signal.aborted || !container) return;
				const eventBus = new lib.EventBus();
				const linkService = new lib.PDFLinkService({ eventBus, externalLinkTarget: lib.LinkTarget.BLANK });
				const findController = new lib.PDFFindController({ eventBus, linkService });
				const options = { container, eventBus, linkService, findController, abortSignal: signal,
					imageResourcesPath: `${ASSETS}images/`, annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE };
				const active = viewer = new lib.PDFViewer(options);
				linkService.setViewer(active);
				eventBus.on("pagesinit", () => {
					// pdf.js subtracts scrollbar padding from clientWidth, even for display:none.
					// A document may also finish loading while collapsed. Fit on first reveal.
					const resize = () => {
						if (!container.clientWidth) return;
						if (!active.currentScaleValue || active.currentScaleValue === "page-width") active.currentScaleValue = "page-width";
						active.update();
					};
					const observer = new ResizeObserver(resize);
					signal.addEventListener("abort", () => observer.disconnect(), { once: true });
					observer.observe(container);
					resize();
					setReady(true);
				}, { signal });
				eventBus.on("pagechanging", (e: { pageNumber: number }) => setPage(e.pageNumber), { signal });
				eventBus.on("scalechanging", (e: { scale: number; presetValue?: string }) => {
					setScale(e.scale);
					setFitWidth(e.presetValue === "page-width");
				}, { signal });
				// The count arrives while searching; stepping between matches reports the new position in the control-state event.
				const onMatches = (e: { state?: number; matchesCount: { current: number; total: number } }) => {
					if (!lastQuery.current || e.state === lib.FindState.PENDING) return;
					if (e.matchesCount.total || e.state === lib.FindState.NOT_FOUND) setMatches(e.matchesCount);
				};
				eventBus.on("updatefindmatchescount", onMatches, { signal });
				eventBus.on("updatefindcontrolstate", onMatches, { signal });
				task = pdfjs.getDocument({
					url,
					cMapUrl: `${ASSETS}cmaps/`,
					cMapPacked: true,
					standardFontDataUrl: `${ASSETS}standard_fonts/`,
					wasmUrl: `${ASSETS}wasm/`,
					iccUrl: `${ASSETS}iccs/`,
				});
				viewerRef.current = viewer;
				busRef.current = eventBus;
				const doc = await task.promise;
				if (signal.aborted) return;
				linkService.setDocument(doc);
				viewer.setDocument(doc);
				setPages(doc.numPages);
				await viewer.pagesPromise; // Also catch asynchronous page/viewer initialization failures.
			} catch (err) {
				if (!signal.aborted) { dispose(); setReady(false); setError(describeFailure(err)); }
			}
		})();
		return dispose;
	}, [url]);

	const goTo = () => {
		const n = Number(pageInput);
		if (viewerRef.current && Number.isInteger(n) && n >= 1 && n <= pages) viewerRef.current.currentPageNumber = n;
		setPageInput("");
	};

	const find = (previous: boolean) => {
		const bus = busRef.current;
		const q = query.trim();
		if (!bus) return;
		if (!q) {
			setMatches(null);
			lastQuery.current = "";
			bus.dispatch("findbarclose", { source: null });
			return;
		}
		const type = q === lastQuery.current ? "again" : "";
		lastQuery.current = q;
		bus.dispatch("find", {
			source: null,
			type,
			query: q,
			caseSensitive: false,
			entireWord: false,
			highlightAll: true,
			findPrevious: previous,
			matchDiacritics: false,
		});
	};

	return (
		<div class="file-view pdf-view">
			<div class="viewer-subbar">
				{ready && (
					<>
						<span class="pdf-pages">
							<input
								class="jump-input pdf-page-input"
								aria-label="Go to page"
								placeholder={String(page)}
								value={pageInput}
								onInput={e => setPageInput((e.target as HTMLInputElement).value)}
								onKeyDown={e => e.key === "Enter" && goTo()}
							/>
							/ {pages}
						</span>
						<button type="button" class="btn-ghost" title="Zoom out" onClick={() => viewerRef.current?.updateScale({ steps: -1 })}>−</button>
						<span class="pdf-zoom">{Math.round(scale * 100)}%</span>
						<button type="button" class="btn-ghost" title="Zoom in" onClick={() => viewerRef.current?.updateScale({ steps: 1 })}>+</button>
						<button type="button" class={`btn-toggle ${fitWidth ? "on" : ""}`} title="Fit width" onClick={() => {
							if (viewerRef.current) viewerRef.current.currentScaleValue = "page-width";
						}}>fit</button>
						<input
							class="jump-input pdf-find"
							placeholder="find…"
							title="Find in document: Enter next, Shift+Enter previous"
							value={query}
							onInput={e => {
								const value = e.currentTarget.value;
								setQuery(value);
								if (lastQuery.current && value.trim() !== lastQuery.current) {
									lastQuery.current = "";
									setMatches(null);
									busRef.current?.dispatch("findbarclose", { source: null });
								}
							}}
							onKeyDown={e => e.key === "Enter" && find(e.shiftKey)}
						/>
						{matches && query.trim() && <span class="pdf-matches">{matches.total ? `${matches.current}/${matches.total}` : "no match"}</span>}
					</>
				)}
				{note && <span class="pdf-note">{note}</span>}
				<a class="btn-ghost viewer-dl" href={downloadHref} title="Download the original file">⤓ download</a>
			</div>
			<div class="pdf-stage">
				<div ref={containerRef} class="pdf-container">
					<div class="pdfViewer" />
				</div>
				{!ready && !error && (
					<div class="drawer-loading pdf-loading">
						<span class="spinner" /> {note ? "converting…" : "loading…"}
					</div>
				)}
				{error && <div class="empty-note pdf-error">⚠ {error}</div>}
			</div>
		</div>
	);
}
