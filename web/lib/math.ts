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
	/** True for `$$…$$`. */
	display: boolean;
}

/** Index of the next `$` in `src` from `index`, for marked's `start()`. */
export function nextMathStart(src: string, index = 0): number {
	return src.indexOf("$", index);
}

/** Matches display math `$$…$$` at the start of `src`. */
export function matchDisplayMath(src: string): MathMatch | null {
	if (!src.startsWith("$$")) return null;
	const end = src.indexOf("$$", 2);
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

/** Matches inline math `$…$` at the start of `src` per the currency/shell rules. */
export function matchInlineMath(src: string): MathMatch | null {
	if (src.charCodeAt(0) !== 36 /* $ */) return null;
	if (src.startsWith("$$")) return null;
	const after = src[1];
	// No space (or line break) right after the opening `$`, and not another `$`.
	if (after === undefined || /\s/.test(after) || after === "$") return null;
	// An unescaped dollar cannot be both part of this TeX and a later opener.
	for (let i = 1; i < src.length; i++) {
		const ch = src[i];
		if (ch === "\n") return null; // inline math stays on one line
		if (ch === "\\" && (src[i + 1] === "$" || src[i + 1] === "\\")) { i++; continue; }
		if (ch !== "$") continue;
		const before = src[i - 1];
		const following = src[i + 1];
		if (before !== undefined && /\s/.test(before)) return null;
		if (following !== undefined && /\d/.test(following)) return null;
		const tex = src.slice(1, i);
		if (!tex.trim()) return null;
		if (!texLooksLikeMath(tex)) return null;
		return { raw: src.slice(0, i + 1), tex, display: false };
	}
	return null;
}
