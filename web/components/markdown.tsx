// Rendered Markdown with workspace link handling.
import { useEffect, useMemo, useRef } from "preact/hooks";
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

export function Md({ text, cwd, className, streaming = false }: { text: string; cwd: string; className?: string; streaming?: boolean }) {
	const hostRef = useRef<HTMLDivElement>(null);
	const html = useMemo(() => renderMarkdown(text, cwd, !streaming), [text, cwd, streaming]);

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
				if (!navigator.clipboard?.writeText) {
					showStatus("unavailable", false);
					return;
				}
				void navigator.clipboard.writeText(code).then(
					() => showStatus("copied", true),
					() => showStatus("failed", false),
				);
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
