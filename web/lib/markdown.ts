// Markdown → sanitized HTML: marked + DOMPurify + highlight.js + KaTeX.
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import katex from "katex";
import { Marked } from "marked";
import type { TokenizerAndRendererExtension } from "marked";
import { imageSrc } from "./links.ts";
import { matchDisplayMath, matchInlineMath } from "./math.ts";

export function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderTex(tex: string, raw: string, display: boolean): string {
	try {
		return katex.renderToString(tex, { displayMode: display, output: "html", throwOnError: true });
	} catch {
		// KaTeX error → fall back to the raw source text.
		return `<span class="math-error">${escapeHtml(raw)}</span>`;
	}
}

const inlineMath: TokenizerAndRendererExtension = {
	name: "inlineMath",
	level: "inline",
	start: (src: string) => src.search(/\$|\\[([]/),
	tokenizer(src: string) {
		const m = matchDisplayMath(src) ?? matchInlineMath(src);
		if (m) return { type: "inlineMath", raw: m.raw, text: m.tex, display: m.display };
	},
	renderer(token) {
		return renderTex(String(token.text), String(token.raw), token.display === true);
	},
};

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

export const mathExtensions = [blockMath, inlineMath];

export function highlightCode(code: string, lang?: string): string {
	const language = lang && hljs.getLanguage(lang) ? lang : undefined;
	try {
		if (language) return hljs.highlight(code, { language }).value;
	} catch {
		/* fall through to escaped */
	}
	return escapeHtml(code);
}

const marked = new Marked({ gfm: true, async: false });
marked.use({
	extensions: mathExtensions,
	renderer: {
		code({ text, lang }) {
			const language = (lang ?? "").split(/\s+/)[0] ?? "";
			return `<pre class="codeblock"><code class="hljs${language ? ` language-${escapeHtml(language)}` : ""}">${highlightCode(text, language)}</code></pre>\n`;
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
	});
	DOMPurify.addHook("afterSanitizeAttributes", node => {
		if (node.tagName === "IMG") {
			const src = node.getAttribute("src") ?? "";
			if (src) node.setAttribute("src", imageSrc(src, currentCwd));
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

/** Renders trusted-ish Markdown (chat, previews) to sanitized HTML. `cache: false` for text still streaming,
 * whose every delta is a new text that would evict finished ones. */
export function renderMarkdown(src: string, cwd: string, cache = true): string {
	const key = cache && src.length <= RENDERED_MAX_CHARS ? `${cwd}\0${src}` : undefined;
	const hit = key === undefined ? undefined : rendered.get(key);
	if (key !== undefined && hit !== undefined) {
		rendered.delete(key);
		rendered.set(key, hit);
		return hit;
	}
	installHooks();
	currentCwd = cwd || "/";
	const html = DOMPurify.sanitize(marked.parse(src) as string, CHAT_SANITIZE);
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
