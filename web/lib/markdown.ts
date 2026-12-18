// Markdown → sanitized HTML: marked + DOMPurify + highlight.js + KaTeX.
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import katex from "katex";
import { Marked, Renderer } from "marked";
import type { MarkedExtension, TokenizerAndRendererExtension } from "marked";
import { imageSrc } from "./links.ts";
import { matchDisplayMath, matchInlineMath } from "./math.ts";

export function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Raw HTML is legal Markdown too. Only compiler-emitted spans may substitute clipboard text.
// getRandomValues, unlike randomUUID, is available on plain HTTP. The proof is not kept in the DOM/cache.
const mathProof = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, "0")).join("");

let inTableCell = false;

/** KaTeX output tagged with the source it was written as, so copying a formula yields its LaTeX. */
function renderTex(tex: string, raw: string, display: boolean): string {
	try {
		const html = katex.renderToString(tex, { displayMode: display, output: "html", throwOnError: true });
		// Marked's GFM cell lexer has already removed one backslash from every escaped pipe.
		if (inTableCell) raw = raw.replace(/\|/g, "\\|");
		return `<span class="math-src${display ? " math-display" : ""}" data-math-proof="${mathProof}" data-tex="${escapeHtml(raw)}">${html}</span>`;
	} catch {
		// KaTeX error → fall back to the raw source text.
		return `<span class="math-error">${escapeHtml(raw)}</span>`;
	}
}

type MarkdownMode = "chat" | "viewer";

const inlineMath = (mode: MarkdownMode): TokenizerAndRendererExtension => ({
	name: "inlineMath",
	level: "inline",
	start: (src: string) => src.search(/\$|\\[([]/),
	tokenizer(src: string) {
		const m = matchDisplayMath(src) ?? matchInlineMath(src, mode);
		if (m) return { type: "inlineMath", raw: m.raw, text: m.tex, display: m.display };
	},
	renderer(token) {
		return renderTex(String(token.text), String(token.raw), token.display === true);
	},
});

// Capture standalone display math before Markdown splits its body into lists, paragraphs, or headings.
const blockMath: TokenizerAndRendererExtension = {
	name: "blockMath",
	level: "block",
	start(src: string) {
		const at = src.search(/\n(?:\\\[|\$\$)[ \t]*\n/);
		return at < 0 ? undefined : at + 1;
	},
	tokenizer(src: string) {
		if (!/^(?:\\\[|\$\$)[ \t]*\n/.test(src)) return;
		const m = matchDisplayMath(src);
		if (m && /^[ \t]*(?:\n|$)/.test(src.slice(m.raw.length))) return { type: "blockMath", raw: m.raw, text: m.tex };
	},
	renderer(token) { return renderTex(String(token.text), String(token.raw), true); },
};

// Standalone AMS environments are display math without an enclosing pair of dollars.
// Tokenize before Markdown can turn alignment rows into headings, tables or lists.
const environmentMath: TokenizerAndRendererExtension = {
	name: "environmentMath",
	level: "block",
	start(src) {
		const at = src.search(/\n {0,3}\\begin\{/);
		return at < 0 ? undefined : at + 1;
	},
	tokenizer(src) {
		const open = /^ {0,3}\\begin\{((?:equation|align|alignat|gather)\*?|aligned|alignedat|gathered|split|cases|[pbBvV]?matrix)\}/.exec(src);
		if (!open) return;
		const close = `\\end{${open[1]}}`;
		const end = src.indexOf(close, open[0].length);
		if (end < 0 || !/^[ \t]*(?:\n|$)/.test(src.slice(end + close.length))) return;
		const raw = src.slice(0, end + close.length);
		return { type: "environmentMath", raw };
	},
	renderer(token) { return renderTex(token.raw, token.raw, true); },
};

export const mathExtensions = [blockMath, inlineMath("chat")];

export function highlightCode(code: string, lang?: string): string {
	const language = lang && hljs.getLanguage(lang) ? lang : undefined;
	try {
		if (language) return hljs.highlight(code, { language }).value;
	} catch {
		/* fall through to escaped */
	}
	return escapeHtml(code);
}

const common: MarkedExtension = {
	gfm: true, async: false,
	renderer: {
		tablecell(cell) {
			inTableCell = true;
			try { return Renderer.prototype.tablecell.call(this, cell); } finally { inTableCell = false; }
		},
		// Active form controls are forbidden in chat. Keep task state visible and copyable.
		checkbox({ checked }) { return `<span class="task-marker">[${checked ? "x" : " "}]</span> `; },
		code({ text, lang }) {
			const language = (lang ?? "").split(/\s+/)[0] ?? "";
			return `<pre class="codeblock"><code class="hljs${language ? ` language-${escapeHtml(language)}` : ""}">${highlightCode(text, language)}</code></pre>\n`;
		},
	},
};

const chat = new Marked(common, { extensions: mathExtensions });
const viewer = new Marked(common, {
	extensions: [blockMath, environmentMath, inlineMath("viewer")],
	renderer: {
		code({ lang, text, raw }) {
			if (!/^(?:math|latex|tex)$/i.test(lang?.trim() ?? "")) return false;
			// Some authors include the display delimiters inside the fence as well.
			const body = text.trim();
			const wrapped = matchDisplayMath(body) ?? matchInlineMath(body, "viewer");
			return renderTex(wrapped?.raw === body ? wrapped.tex : body, raw.trimEnd(), true);
		},
	},
});

// Context for the DOMPurify hooks (set per render call).
let currentCwd = "/";

let hooksInstalled = false;
function installHooks(): void {
	if (hooksInstalled) return;
	hooksInstalled = true;
	DOMPurify.addHook("uponSanitizeAttribute", (node, attr) => {
		// Bare filenames with a line suffix resemble URI schemes to the sanitizer/browser.
		if (node.tagName === "A" && attr.attrName === "href" && /^[a-z][a-z\d.+-]*:\d+(?:-\d+)?$/i.test(attr.attrValue)) attr.attrValue = `./${attr.attrValue}`;
		// DOMPurify deliberately rejects some attribute values (even the inequality `a[i]>0`).
		// Preserve such source as inert JSON with no markup delimiters; do not weaken its policy.
		if (attr.attrName === "data-tex" && node.getAttribute("data-math-proof") === mathProof &&
			!DOMPurify.isValidAttribute("span", attr.attrName, attr.attrValue)) {
			node.setAttribute("data-tex-json", JSON.stringify(attr.attrValue).replace(/</g, "\\u003c").replace(/>/g, "\\u003e"));
			attr.keepAttr = false;
		}
	});
	DOMPurify.addHook("afterSanitizeAttributes", node => {
		if (node.hasAttribute("data-math-proof") || node.hasAttribute("data-tex") || node.hasAttribute("data-tex-json")) {
			if (node.getAttribute("data-math-proof") !== mathProof) {
				node.removeAttribute("data-tex");
				node.removeAttribute("data-tex-json");
			}
			node.removeAttribute("data-math-proof");
		}
		if (node.tagName === "IMG") {
			const src = node.getAttribute("src") ?? "";
			node.removeAttribute("data-original-src");
			if (src) {
				const url = imageSrc(src, currentCwd);
				if (src !== url) {
					node.setAttribute("data-original-src", src);
					node.setAttribute("src", url);
				}
			}
			node.setAttribute("loading", "lazy");
		}
		if (node.tagName === "A") {
			const href = node.getAttribute("href") ?? "";
			if (/^https?:\/\//i.test(href)) {
				node.setAttribute("target", "_blank");
				node.setAttribute("rel", "noopener noreferrer");
			}
		}
	});
}

const CHAT_SANITIZE = {
	ADD_ATTR: ["target"],
	FORBID_TAGS: ["style", "form", "input", "select", "textarea", "button"],
	// Default allowlist plus the workspace `diff:` and `file:` link schemes.
	ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|file|diff):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i,
};

/** Rendered HTML of finished texts, so returning to a session or remounting a message skips parsing. */
const rendered = new Map<string, string>();
const RENDERED_MAX = 1000;
/** Larger texts (file previews) are rare to revisit and would dominate the cache's memory. */
const RENDERED_MAX_CHARS = 64 * 1024;

export function clearRenderedMarkdown(): void {
	rendered.clear();
}

/** Markdown → HTML before sanitizing: what `renderMarkdown` cleans. Never insert it into the page as is. */
export function markdownToUnsafeHtml(src: string, mode: MarkdownMode = "chat"): string {
	return (mode === "viewer" ? viewer : chat).parse(src) as string;
}

/** Renders trusted-ish Markdown (chat, previews) to sanitized HTML. `cache: false` for text still streaming,
 * whose every delta is a new text that would evict finished ones. */
export function renderMarkdown(src: string, cwd: string, cache = true, mode: MarkdownMode = "chat"): string {
	const key = cache && src.length <= RENDERED_MAX_CHARS ? `${mode}\0${cwd}\0${src}` : undefined;
	const hit = key === undefined ? undefined : rendered.get(key);
	if (key !== undefined && hit !== undefined) {
		rendered.delete(key);
		rendered.set(key, hit);
		return hit;
	}
	installHooks();
	currentCwd = cwd || "/";
	const html = DOMPurify.sanitize(markdownToUnsafeHtml(src, mode), CHAT_SANITIZE);
	if (key !== undefined) {
		rendered.set(key, html);
		if (rendered.size > RENDERED_MAX) rendered.delete(rendered.keys().next().value!);
	}
	return html;
}

/** Sanitizes an agent-provided `form` UiRequest: form controls allowed, no scripts/handlers. */
export function sanitizeFormHtml(html: string): string {
	installHooks();
	currentCwd = "/";
	return DOMPurify.sanitize(html, {
		FORBID_ATTR: ["action", "formaction", "method", "target"],
		FORBID_TAGS: ["style"],
	});
}
