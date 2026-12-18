// Pure inline/display math detection for Markdown rendering.
// Inline `$…$` only counts as math when it does not look like currency or shell:
// no space after the opening `$`, no space before the closing `$`, the closing
// `$` is not followed by a digit, and the span stays on one line. `$$…$$` is
// display math. Code spans are excluded by the Markdown tokenizer ordering
// (the code-span tokenizer consumes backticked text before we ever see it).

export interface MathMatch {
	/** Full matched source including delimiters. */
	raw: string;
	/** TeX between the delimiters. */
	tex: string;
	/** True for display delimiters. */
	display: boolean;
}

/** An even backslash run before a delimiter leaves it active; an odd one escapes it. */
function closingDelimiter(src: string, delimiter: string): number {
	for (let at = src.indexOf(delimiter, 2); at !== -1; at = src.indexOf(delimiter, at + 1)) {
		let start = at;
		while (start > 0 && src[start - 1] === "\\") start--;
		if ((at - start) % 2 === 0) return at;
	}
	return -1;
}

/** Matches display math `$$…$$` or `\[…\]` at the start of `src`. */
export function matchDisplayMath(src: string): MathMatch | null {
	const open = src.startsWith("$$") ? "$$" : src.startsWith("\\[") ? "\\[" : null;
	if (open === null) return null;
	const end = closingDelimiter(src, open === "$$" ? "$$" : "\\]");
	if (end < 0) return null;
	const tex = src.slice(2, end);
	if (!tex.trim()) return null;
	return { raw: src.slice(0, end + 2), tex, display: true };
}

const CJK_PUNCT = /[\u3000-\u303f\uff00-\uffef\u2014\u2026]/;
const CJK_CHAR = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;

/** Prices/text like `$100万` or `$看起来$` are not math; CJK needs a math operator. */
function texLooksLikeMath(tex: string): boolean {
	const stripped = tex.replace(/\\text\{[^}]*\}/g, "");
	if (CJK_PUNCT.test(stripped)) return false;
	if (CJK_CHAR.test(stripped) && !/[\\=<>^_]/.test(stripped)) return false;
	return true;
}

/** Matches inline math `\(…\)` or `$…$` (the latter per the currency/shell rules) at the start of `src`. */
export function matchInlineMath(src: string, mode: "chat" | "viewer" = "chat"): MathMatch | null {
	if (src.startsWith("\\(")) {
		// Explicit delimiters: always math; just keep it within one paragraph.
		const end = closingDelimiter(src, "\\)");
		if (end < 0) return null;
		const tex = src.slice(2, end);
		if (!tex.trim() || tex.includes("\n\n")) return null;
		return { raw: src.slice(0, end + 2), tex, display: false };
	}
	if (src.charCodeAt(0) !== 36 /* $ */) return null;
	if (src.startsWith("$$")) return null;
	const after = src[1];
	if (after === undefined || after === "$") return null;
	// GitHub's $`…`$ form protects punctuation such as underscores from Markdown.
	if (mode === "viewer" && after === "`") {
		const end = src.indexOf("`$", 2);
		if (end < 0) return null;
		const tex = src.slice(2, end);
		if (!tex.trim() || /[\n`]/.test(tex)) return null;
		return { raw: src.slice(0, end + 2), tex, display: false };
	}
	const padded = mode === "viewer" && (after === " " || after === "\t");
	if (!padded && /\s/.test(after)) return null;
	// An unescaped dollar cannot be both part of this TeX and a later opener.
	for (let i = 1; i < src.length; i++) {
		const ch = src[i];
		if (ch === "\n") return null; // inline math stays on one line
		if (ch === "\\" && (src[i + 1] === "$" || src[i + 1] === "\\")) { i++; continue; }
		if (ch !== "$") continue;
		const before = src[i - 1];
		const following = src[i + 1];
		// Accept balanced padding in files, not a price/shell variable followed by another opener.
		if (padded !== (before === " " || before === "\t")) return null;
		if (following !== undefined && /\d/.test(following)) return null;
		const tex = src.slice(1, i);
		if (!tex.trim() || (padded && (tex.includes("`") || following === "$"))) return null;
		if (!texLooksLikeMath(tex)) return null;
		return { raw: src.slice(0, i + 1), tex, display: false };
	}
	return null;
}
