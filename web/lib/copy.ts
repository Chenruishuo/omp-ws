// Copy as source: a selection over rendered Markdown copies the Markdown it came from (LaTeX as
// written, code fenced, tables as GFM) plus a style-free HTML flavor for rich editors.

/** UI chrome inside or around rendered content that is never part of what was written. */
const NOISE = "button, input, select, textarea, script, style, template, [hidden]";
const BLOCK = new Set([
	"ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DETAILS", "DIV", "DL", "DT", "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER",
	"FORM", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "SUMMARY", "TABLE", "UL",
]);
const MATH = ".math-src:is([data-tex], [data-tex-json])";
const FORMATTING = "b,strong,i,em,s,del";
const ENTITY_AMPERSAND = /&(?=(?:#\d+|#x[\da-f]+|[a-z][\da-z]*);)/gi;
const KEEP_ATTRS = { href: true, src: true, alt: true, title: true, colspan: true, rowspan: true, align: true, start: true, open: true, value: true, reversed: true };

const isElement = (node: Node): node is Element => node.nodeType === 1;
const isNoise = (el: Element) => el.matches(NOISE) || (el as HTMLElement).style?.display === "none";
const isBlock = (el: Element) => BLOCK.has(el.tagName) || el.matches(`${MATH}.math-display`);

function formula(el: Element): string {
	return el.getAttribute("data-tex") ?? JSON.parse(el.getAttribute("data-tex-json")!);
}

/** Text as written: skips UI chrome, keeps every character of the rest (code, preformatted output). */
function sourceText(node: Node): string {
	if (!isElement(node)) return node.nodeType === 3 ? node.nodeValue ?? "" : [...node.childNodes].map(sourceText).join("");
	if (isNoise(node)) return "";
	if (node.matches(MATH)) return formula(node);
	return [...node.childNodes].map(sourceText).join("");
}

function fence(text: string, min: number, char = "`"): string {
	let longest = 0;
	for (const run of text.match(new RegExp(`${char}+`, "g")) ?? []) longest = Math.max(longest, run.length);
	return char.repeat(Math.max(min, longest + 1));
}

function codeSpan(text: string): string {
	if (!text) return "";
	const ticks = fence(text, 1);
	const pad = text.startsWith("`") || text.endsWith("`") || (/^ .* $/s.test(text) && /[^ ]/.test(text)) ? " " : "";
	return `${ticks}${pad}${text}${pad}${ticks}`;
}

/** Emphasis markers hug the text: surrounding spaces move outside them. */
function wrap(inner: string, marker: string, el: Element): string {
	// Touching Markdown delimiters can form a single, different run (e.g. **a****b**).
	if (el.nextSibling && isElement(el.nextSibling) && el.nextSibling.matches(FORMATTING)) {
		return `<${el.localName}>${inner}</${el.localName}>`;
	}
	const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
	return m[2] ? `${m[1]}${marker}${m[2]}${marker}${m[3]}` : inner;
}

function destination(url: string, title: string | null): string {
	url = url.replace(ENTITY_AMPERSAND, "&amp;");
	const href = /[()\s<>]/.test(url) ? `<${url.replace(/[\\<>]/g, "\\$&")}>` : url.replace(/\\/g, "\\\\");
	return title === null ? href : `${href} "${title.replace(ENTITY_AMPERSAND, "&amp;").replace(/[\\"]/g, "\\$&")}"`;
}

// Brackets are structural in a generated link/image label, unlike in ordinary copied prose.
// Balanced text such as arr[i] needs no escaping; an unmatched bracket can destroy the entire link.
function labelLiteral(text: string): string {
	if (!/[\\[\]]/.test(text)) return text;
	let depth = 0, unbalanced = false;
	for (const char of text) {
		if (char === "[") depth++;
		else if (char === "]" && --depth < 0) { unbalanced = true; break; }
	}
	// A literal backslash before punctuation (or the closing label delimiter) must survive parsing.
	const literal = text.replace(/\\(?=[!-/:-@\[-`{-~]|$)/g, "\\\\");
	return unbalanced || depth !== 0 ? literal.replace(/[[\]]/g, "\\$&") : literal;
}

interface InlineContext { cell?: boolean; label?: boolean }

function inline(node: Node, context?: InlineContext): string {
	let out = "";
	for (const child of node.childNodes) {
		if (!isElement(child)) {
			if (child.nodeType === 3) {
				const text = child.nodeValue ?? "";
				out += context?.label ? labelLiteral(text) : text;
			}
			continue;
		}
		if (isNoise(child)) continue;
		out += isBlock(child) && !child.matches(MATH) ? `\n${block(child)}\n` : inlineElement(child, context);
	}
	return out;
}

function inlineElement(el: Element, context?: InlineContext): string {
	if (el.matches(MATH)) {
		const raw = formula(el);
		// The cell writer escapes all its pipes together. Don't escape this formula's GFM pipes twice.
		return context?.cell ? raw.replace(/\\\|/g, "|") : raw;
	}
	switch (el.tagName) {
		case "STRONG": case "B": return wrap(inline(el, context), "**", el);
		case "EM": case "I": return wrap(inline(el, context), "*", el);
		case "DEL": case "S": return wrap(inline(el, context), "~~", el);
		case "CODE": {
			const code = codeSpan(sourceText(el));
			// An inert separator keeps adjacent spans' backticks from becoming one delimiter run.
			return el.nextSibling && isElement(el.nextSibling) && el.nextSibling.tagName === "CODE" ? `${code}<!---->` : code;
		}
		case "BR": return "  \n";
		case "IMG": {
			const src = el.getAttribute("data-original-src") ?? el.getAttribute("src");
			const alt = el.getAttribute("alt") ?? "";
			return src === null ? alt : `![${labelLiteral(alt)}](${destination(src, el.getAttribute("title"))})`;
		}
		case "A": {
			const href = el.getAttribute("href");
			if (href === null) return inline(el, context);
			if (!el.childElementCount && el.textContent === href) return href;
			const label = inline(el, { ...context, label: true });
			return label === href ? href : `[${label}](${destination(href, el.getAttribute("title"))})`;
		}
		default: return el.matches(".math-error, .task-marker") ? sourceText(el) : inline(el, context);
	}
}

/** Children as Markdown blocks; inline runs between blocks become their own paragraphs. */
function blocks(node: Node, tight = false): string {
	const out: string[] = [];
	let run = "";
	const flush = () => {
		const text = run.trim();
		if (text) out.push(text);
		run = "";
	};
	for (const child of node.childNodes) {
		if (!isElement(child)) {
			if (child.nodeType === 3) run += child.nodeValue ?? "";
			continue;
		}
		if (isNoise(child)) continue;
		if (!isBlock(child)) {
			run += inlineElement(child);
			continue;
		}
		flush();
		const text = block(child);
		if (text) out.push(text);
	}
	flush();
	return out.join(tight ? "\n" : "\n\n");
}

const indent = (text: string, pad: string) => text.split("\n").map((line, i) => (i === 0 || !line ? line : pad + line)).join("\n");

/** The displayed ordinal at a cut, including overrides on an earlier (unselected) HTML list item. */
function ordinalAt(ol: Element, first: Element): number {
	const step = ol.hasAttribute("reversed") ? -1 : 1;
	let offset = 0;
	for (let p: Element | null = first; p; p = p.previousElementSibling) {
		if (p.tagName !== "LI") continue;
		if (p.hasAttribute("value")) return (p as HTMLLIElement).value + offset;
		offset += step;
	}
	const start = step < 0 && !ol.hasAttribute("start") ? ol.querySelectorAll(":scope > li").length : (ol as HTMLOListElement).start;
	return start + offset - step;
}

function list(el: Element): string {
	const ordered = el.tagName === "OL";
	const items = [...el.children].filter(child => child.tagName === "LI");
	let n = ordered && items[0] ? ordinalAt(el, items[0]) : 1;
	const step = el.hasAttribute("reversed") ? -1 : 1;
	const tight = !items.some(li => [...li.children].some(child => child.tagName === "P"));
	return items.map(li => {
		if (ordered && li.hasAttribute("value")) n = (li as HTMLLIElement).value;
		const marker = ordered ? `${n}. ` : "- ";
		n += step;
		return marker + indent(blocks(li, tight), " ".repeat(marker.length));
	}).join(tight ? "\n" : "\n\n");
}

function table(el: Element): string {
	const rows = [...el.querySelectorAll("tr")].filter(tr => tr.closest("table") === el);
	if (!rows.length) return "";
	const cells = rows.map(tr => [...tr.children]
		.filter(cell => cell.tagName === "TD" || cell.tagName === "TH")
		.map(cell => inline(cell, { cell: true }).replace(/ {2}\n/g, "<br>").replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|").trim()));
	const width = cells.reduce((widest, row) => Math.max(widest, row.length), 0);
	const head = [...rows[0]!.children].filter(cell => cell.tagName === "TD" || cell.tagName === "TH");
	const align = Array.from({ length: width }, (_, i) => {
		const a = head[i]?.getAttribute("align") ?? (head[i] as HTMLElement | undefined)?.style?.textAlign ?? "";
		return a === "center" ? ":---:" : a === "right" ? "---:" : a === "left" ? ":---" : "---";
	});
	const line = (row: string[]) => `| ${Array.from({ length: width }, (_, i) => row[i] ?? "").join(" | ")} |`;
	return [line(cells[0]!), `| ${align.join(" | ")} |`, ...cells.slice(1).map(line)].join("\n");
}

function block(el: Element): string {
	if (el.matches(MATH)) return formula(el);
	switch (el.tagName) {
		case "H1": case "H2": case "H3": case "H4": case "H5": case "H6": {
			const text = inline(el).replace(/\s*\n\s*/g, " ").trim();
			return "#".repeat(Number(el.tagName[1])) + (text ? ` ${text}` : "");
		}
		case "DETAILS": {
			const summary = el.querySelector(":scope > summary");
			return el.hasAttribute("open") ? blocks(el) : summary ? inline(summary) : "";
		}
		case "P": return inline(el);
		case "PRE": {
			const code = el.querySelector(":scope > code");
			const lang = /(?:^|\s)language-(\S+)/.exec(code?.className ?? "")?.[1] ?? "";
			const text = sourceText(el).replace(/\n$/, "");
			const ticks = fence(text, 3, lang.includes("`") ? "~" : "`");
			return `${ticks}${lang}\n${text}\n${ticks}`;
		}
		case "UL": case "OL": return list(el);
		case "LI": return `- ${indent(blocks(el, true), "  ")}`;
		case "TABLE": return table(el);
		case "BLOCKQUOTE": return blocks(el).split("\n").map(line => (line ? `> ${line}` : ">")).join("\n");
		case "HR": return "---";
		default: return blocks(el);
	}
}

/** Markdown for a node's contents (a cut fragment or a whole rendered element). */
export function toMarkdown(node: Node): string {
	return blocks(node);
}

/** Clone only retained content: don't copy an entire KaTeX layout just to discard it. */
function cleanNode(node: Node, parent: Node, doc: Document): void {
	if (!isElement(node)) {
		if (node.nodeType === 3) parent.appendChild(doc.createTextNode(node.nodeValue ?? ""));
		return;
	}
	if (isNoise(node)) return;
	if (node.matches(MATH)) {
		const text = doc.createTextNode(formula(node));
		// Inline display math may already live in a paragraph (or in emphasis inside it).
		if (node.classList.contains("math-display") && !node.closest("p,h1,h2,h3,h4,h5,h6,a,em,strong")) {
			parent.appendChild(doc.createElement("p")).appendChild(text);
		} else parent.appendChild(text);
		return;
	}
	const el = doc.createElementNS(node.namespaceURI, node.localName);
	for (const attr of node.attributes) if (Object.hasOwn(KEEP_ATTRS, attr.name)) el.setAttribute(attr.name, attr.value);
	parent.appendChild(el);
	for (const child of node.childNodes) cleanNode(child, el, doc);
}

/** Style-free HTML for a node's contents, with formula source instead of KaTeX layout. */
export function toCleanHtml(node: Node): string {
	const doc = node.ownerDocument ?? (node as Document);
	const box = doc.createElement("div");
	for (const child of node.childNodes) cleanNode(child, box, doc);
	return box.innerHTML;
}

function closest(node: Node, selector: string): Element | null {
	return (isElement(node) ? node : node.parentElement)?.closest(selector) ?? null;
}

/** The two boundary paths are the only places where a subtree can be partially selected. */
function boundaryPath(root: Element, boundary: Node): Map<Node, Node> {
	const path = new Map<Node, Node>();
	for (let n = boundary; n !== root && n.parentNode; n = n.parentNode) path.set(n.parentNode, n);
	return path;
}

function selectedContents(root: Element, r: Range): Node {
	const start = boundaryPath(root, r.startContainer), end = boundaryPath(root, r.endContainer);
	function slice(node: Node): Node | null {
		if (node !== r.startContainer && node !== r.endContainer && !start.has(node) && !end.has(node)) return node.cloneNode(true);
		if (!isElement(node)) {
			const value = node.nodeValue?.slice(node === r.startContainer ? r.startOffset : 0, node === r.endContainer ? r.endOffset : undefined);
			return value ? root.ownerDocument.createTextNode(value) : null;
		}
		const shell = node.cloneNode(false) as Element;
		const first = node === r.startContainer ? node.childNodes[r.startOffset] : start.get(node) ?? node.firstChild;
		const stop = node === r.endContainer ? node.childNodes[r.endOffset] : end.get(node)?.nextSibling;
		for (let child = first; child && child !== stop; child = child.nextSibling) {
			const cut = slice(child);
			if (!cut) continue;
			if (!shell.firstElementChild && isElement(child) && (child.tagName === "LI" || child.matches("td, th"))) {
				if (node.tagName === "OL") {
					const n = ordinalAt(node, child);
					if (n !== 1 || node.hasAttribute("reversed") || node.hasAttribute("start")) shell.setAttribute("start", String(n));
				} else if (node.tagName === "TR" && !end.has(node) && node !== r.endContainer) {
					// A cut spanning rows keeps the first row's cells above the right columns.
					for (let p = child.previousElementSibling; p; p = p.previousElementSibling) if (p.matches("td, th")) shell.prepend(p.cloneNode(false));
				}
			}
			shell.appendChild(cut);
		}
		return shell.hasChildNodes() ? shell : null;
	}
	return slice(root) ?? root.ownerDocument.createDocumentFragment();
}

/** What a selection over rendered Markdown should copy; null leaves the browser's own copy alone. */
export function selectionClipboard(range: Range): { text: string; html?: string } | null {
	const common = range.commonAncestorContainer;
	const commonEl = isElement(common) ? common : common.nodeType === 9 ? (common as Document).body : common.parentElement;
	if (!commonEl) return null;
	const md = commonEl.closest(".md");
	if (!md) {
		let touches = false;
		for (const el of commonEl.querySelectorAll(".md")) if (range.intersectsNode(el)) { touches = true; break; }
		if (!touches) return null;
	}

	// Inside code the characters are the source; no fences or emphasis to restore.
	if (commonEl.closest("pre, code")) return { text: sourceText(range.cloneContents()) };

	// A formula is copied whole: half a KaTeX layout has no source.
	const r = range.cloneRange();
	const startMath = closest(r.startContainer, MATH);
	if (startMath) r.setStartBefore(startMath);
	const endMath = closest(r.endContainer, MATH);
	if (endMath) r.setEndAfter(endMath);

	// One block's inside copies as that block's content (a word from a list item is not a list item);
	// a cut across list items or table rows keeps the list or table they belong to.
	const at = r.commonAncestorContainer;
	let root = isElement(at) ? at : at.parentElement ?? commonEl;
	while (/^(?:TR|THEAD|TBODY|TFOOT)$/.test(root.tagName) && root.parentElement) root = root.parentElement;
	const content = selectedContents(root, r);
	if (/^(?:UL|OL|TABLE)$/.test(root.tagName)) {
		const frag = root.ownerDocument!.createDocumentFragment();
		frag.appendChild(content);
		return { text: toMarkdown(frag), html: toCleanHtml(frag) };
	}
	// Don't trim a cut's actual edge spaces or insert paragraph breaks around display math inside prose.
	// The block writer is still needed for a selection across real block children (including top-level math).
	let writer = inline;
	for (const child of content.childNodes) {
		if (isElement(child) && isBlock(child) && (!child.matches(MATH) || root.matches(".md"))) {
			writer = toMarkdown;
			break;
		}
	}
	return { text: writer(content), html: toCleanHtml(content) };
}

/** Routes the user's own copy (Ctrl/Cmd+C, context menu) over rendered Markdown through `selectionClipboard`. */
export function installCopyHandler(doc: Document): void {
	doc.addEventListener("copy", event => {
		if (!event.clipboardData || event.defaultPrevented) return;
		const active = doc.activeElement as HTMLElement | null;
		if (active && (active.tagName === "TEXTAREA" || active.tagName === "INPUT" || active.isContentEditable)) return;
		const sel = doc.getSelection();
		if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
		const ranges = Array.from({ length: sel.rangeCount }, (_, i) => sel.getRangeAt(i)).filter(r => !r.collapsed);
		const parts = ranges.map(selectionClipboard);
		if (!parts.some(Boolean)) return;
		const docParts = parts.map((part, i) => {
			if (part) return part;
			const range = ranges[i]!, content = range.cloneContents();
			if (closest(range.commonAncestorContainer, "pre,code")) return { text: sourceText(content) };
			return { text: content.childElementCount ? toMarkdown(content) : content.textContent ?? "", html: toCleanHtml(content) };
		});
		event.clipboardData.setData("text/plain", docParts.map(p => p.text).join("\n\n"));
		if (docParts.some(p => p.html !== undefined)) {
			const html = docParts.map(p => {
				if (p.html !== undefined) return p.html;
				const pre = doc.createElement("pre");
				pre.textContent = p.text;
				return pre.outerHTML;
			});
			event.clipboardData.setData("text/html", html.join("<br>"));
		}
		event.preventDefault();
	});
}

/** Intercept the command before the document's ordinary selection-copy handler. */
function copyCommand(text: string, html?: string): boolean {
	if (typeof document.execCommand !== "function") return false;
	let written = false;
	const onCopy = (event: ClipboardEvent) => {
		if (!event.clipboardData) return;
		event.clipboardData.setData("text/plain", text);
		if (html !== undefined) event.clipboardData.setData("text/html", html);
		event.preventDefault();
		event.stopImmediatePropagation();
		written = true;
	};
	document.addEventListener("copy", onCopy, true);
	try {
		return document.execCommand("copy") && written;
	} catch {
		return false;
	} finally {
		document.removeEventListener("copy", onCopy, true);
	}
}

/** Prefer both requested flavors; text-only is the last resort for rich copies. */
export async function copyToClipboard(text: string, html?: string): Promise<boolean> {
	const clipboard = navigator.clipboard;
	if (html !== undefined) {
		if (clipboard?.write && typeof ClipboardItem !== "undefined") {
			try {
				await clipboard.write([new ClipboardItem({
					"text/plain": new Blob([text], { type: "text/plain" }),
					"text/html": new Blob([html], { type: "text/html" }),
				})]);
				return true;
			} catch { /* try the synchronous rich clipboard path */ }
		}
		if (copyCommand(text, html)) return true;
	}
	if (clipboard?.writeText) {
		try { await clipboard.writeText(text); return true; } catch { /* try the command for plain text */ }
	}
	return html === undefined && copyCommand(text);
}
