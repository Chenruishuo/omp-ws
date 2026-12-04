// Floating "Insert into chat" button for text selections in viewers.
import type { RefObject } from "preact";
import { useEffect, useState } from "preact/hooks";
import { app } from "../lib/store.ts";

export interface SelectionInfo {
	text: string;
	startLine: number;
	endLine: number;
}

export function InsertButton({
	containerRef,
	contentSelector,
	makeBlock,
}: {
	containerRef: RefObject<HTMLElement | null>;
	/** Selector of the element holding the full text (line math). */
	contentSelector: string;
	makeBlock: (sel: SelectionInfo) => string;
}) {
	const [pos, setPos] = useState<{ x: number; y: number; sel: SelectionInfo } | null>(null);

	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		const onMouseUp = () => {
			// Let the selection settle first.
			setTimeout(() => {
				const selection = window.getSelection();
				if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
					setPos(null);
					return;
				}
				const range = selection.getRangeAt(0);
				const content = container.matches(contentSelector) ? container : container.querySelector(contentSelector);
				if (!content || !content.contains(range.commonAncestorContainer)) {
					setPos(null);
					return;
				}
				const text = selection.toString();
				if (!text.trim()) {
					setPos(null);
					return;
				}
				const pre = range.cloneRange();
				pre.selectNodeContents(content);
				pre.setEnd(range.startContainer, range.startOffset);
				const startLine = pre.toString().split("\n").length;
				const endLine = startLine + text.replace(/\n$/, "").split("\n").length - 1;
				const rect = range.getBoundingClientRect();
				const host = container.getBoundingClientRect();
				setPos({
					x: Math.min(Math.max(rect.left - host.left, 8), host.width - 140),
					y: rect.bottom - host.top + container.scrollTop + 6,
					sel: { text, startLine, endLine },
				});
			}, 0);
		};
		const onDocDown = (event: Event) => {
			if (event.target instanceof Element && event.target.closest(".insert-btn")) return;
			setPos(null);
		};
		container.addEventListener("mouseup", onMouseUp);
		document.addEventListener("mousedown", onDocDown);
		return () => {
			container.removeEventListener("mouseup", onMouseUp);
			document.removeEventListener("mousedown", onDocDown);
		};
	}, [containerRef.current, contentSelector]);

	if (!pos) return null;
	return (
		<button
			class="insert-btn"
			style={{ left: `${pos.x}px`, top: `${pos.y}px` }}
			onClick={() => {
				app.insertIntoComposer(makeBlock(pos.sel));
				setPos(null);
				window.getSelection()?.removeAllRanges();
			}}
		>
			⤷ Insert into chat
		</button>
	);
}

const COMMENT_BY_LANG: Record<string, [string, string]> = {
	python: ["# ", ""],
	bash: ["# ", ""],
	ruby: ["# ", ""],
	yaml: ["# ", ""],
	ini: ["# ", ""],
	r: ["# ", ""],
	perl: ["# ", ""],
	makefile: ["# ", ""],
	dockerfile: ["# ", ""],
	sql: ["-- ", ""],
	lua: ["-- ", ""],
	xml: ["<!-- ", " -->"],
	markdown: ["<!-- ", " -->"],
	css: ["/* ", " */"],
	scss: ["/* ", " */"],
	less: ["/* ", " */"],
};

/** Fenced block with a `<path>:<start>-<end>` header comment. */
export function fencedBlock(header: string, text: string, language: string): string {
	const [open, close] = COMMENT_BY_LANG[language] ?? ["// ", ""];
	const body = text.replace(/\n$/, "");
	let length = 3;
	for (const match of body.matchAll(/`{3,}/g)) length = Math.max(length, match[0].length + 1);
	const fence = "`".repeat(length);
	return `${fence}${language}\n${open}${header}${close}\n${body}\n${fence}`;
}
