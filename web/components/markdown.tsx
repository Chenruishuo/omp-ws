// Rendered Markdown with workspace link handling.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { copyToClipboard, toCleanHtml } from "../lib/copy.ts";
import { parseLink } from "../lib/links.ts";
import { renderMarkdown } from "../lib/markdown.ts";
import { app } from "../lib/store.ts";

/** Routes a click on a rendered link; returns true when handled internally. */
export function openLink(href: string, cwd: string): boolean {
	const target = parseLink(href, cwd);
	if (!target) return true; // ignore unknown schemes / bare anchors
	if (target.kind === "external") return false; // let the browser open it (target=_blank)
	if (target.kind === "diff") {
		app.openViewer({ type: "diff", rev: target.rev, ...(target.path !== undefined ? { path: target.path } : {}) });
	} else {
		app.openViewer({
			type: "file",
			path: target.path,
			...(target.line !== undefined ? { line: target.line } : {}),
			...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
		});
	}
	return true;
}

export function Md({ text, cwd, className, streaming = false, mode = "chat" }: { text: string; cwd: string; className?: string; streaming?: boolean; mode?: "chat" | "viewer" }) {
	const hostRef = useRef<HTMLDivElement>(null);
	const html = useMemo(() => renderMarkdown(text, cwd, !streaming, mode), [text, cwd, streaming, mode]);

	useEffect(() => {
		const root = hostRef.current;
		if (!root) return;
		for (const pre of root.querySelectorAll("pre")) {
			const codeEl = pre.querySelector(":scope > code");
			if (!codeEl || pre.querySelector(":scope > .code-copy")) continue;
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "code-copy";
			btn.textContent = "copy";
			btn.setAttribute("aria-label", "Copy code block");
			btn.addEventListener("click", ev => {
				ev.stopPropagation();
				const code = codeEl.textContent ?? "";
				const showStatus = (label: string, ok: boolean) => {
					btn.textContent = label;
					btn.classList.toggle("copied", ok);
					setTimeout(() => {
						btn.textContent = "copy";
						btn.classList.remove("copied");
					}, 1500);
				};
				void copyToClipboard(code).then(ok => showStatus(ok ? "copied" : "failed", ok));
			});
			pre.appendChild(btn);
		}
	}, [html]);

	const onClick = (event: MouseEvent) => {
		const el = event.target instanceof Element ? event.target.closest("a") : null;
		if (!el) return;
		const href = el.getAttribute("href") ?? "";
		if (openLink(href, cwd)) event.preventDefault();
	};
	// eslint-disable-next-line react/no-danger
	return <div ref={hostRef} class={`md ${className ?? ""}`} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** Copies a whole rendered message: its Markdown source as text, its rendering (LaTeX as written) as HTML. */
export function CopyButton({ text }: { text: string }) {
	const [status, setStatus] = useState<"copied" | "failed" | null>(null);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const onClick = (event: MouseEvent) => {
		const md = (event.currentTarget as HTMLElement).closest("[data-copy-scope]")?.querySelector(".md");
		void copyToClipboard(text, md ? toCleanHtml(md) : undefined).then(ok => {
			setStatus(ok ? "copied" : "failed");
			clearTimeout(timer.current);
			timer.current = setTimeout(() => setStatus(null), 1500);
		});
	};
	return (
		<button type="button" class={`btn-ghost msg-copy ${status ?? ""}`} title="Copy as Markdown" onClick={onClick}>
			{status ?? "copy"}
		</button>
	);
}
