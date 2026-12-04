// Rendered Markdown with workspace link handling.
import { useMemo } from "preact/hooks";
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

export function Md({ text, cwd, className }: { text: string; cwd: string; className?: string }) {
	const html = useMemo(() => renderMarkdown(text, cwd), [text, cwd]);
	const onClick = (event: MouseEvent) => {
		const el = event.target instanceof Element ? event.target.closest("a") : null;
		if (!el) return;
		const href = el.getAttribute("href") ?? "";
		if (openLink(href, cwd)) event.preventDefault();
	};
	// eslint-disable-next-line react/no-danger
	return <div class={`md ${className ?? ""}`} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}
