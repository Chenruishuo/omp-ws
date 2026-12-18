import { describe, expect, test } from "bun:test";
import { matchDisplayMath, matchInlineMath } from "../../web/lib/math.ts";
import { Marked } from "marked";
import { markdownToUnsafeHtml, mathExtensions } from "../../web/lib/markdown.ts";

describe("matchInlineMath", () => {
	test("accepts plain math", () => {
		const m = matchInlineMath("$x^2$ rest");
		expect(m).toEqual({ raw: "$x^2$", tex: "x^2", display: false });
	});

	test("accepts math with internal operators", () => {
		expect(matchInlineMath("$a_i + b_j$")?.tex).toBe("a_i + b_j");
		expect(matchInlineMath("$\\frac{1}{2}$")?.tex).toBe("\\frac{1}{2}");
	});

	test("rejects bare currency: $5", () => {
		expect(matchInlineMath("$5")).toBeNull();
	});

	test("rejects prices: $49.99", () => {
		expect(matchInlineMath("$49.99 total")).toBeNull();
	});

	test("rejects currency ranges: $3–$5/月", () => {
		expect(matchInlineMath("$3–$5/月")).toBeNull();
	});

	test("rejects adjacent prices: $10 and $20", () => {
		expect(matchInlineMath("$10 and $20 fee")).toBeNull();
	});

	test("rejects shell variables: $HOME", () => {
		expect(matchInlineMath("$HOME/bin")).toBeNull();
		expect(matchInlineMath("$PATH or $EDITOR")).toBeNull();
	});

	test("rejects space after opening $", () => {
		expect(matchInlineMath("$ x^2$")).toBeNull();
	});

	test("rejects space before closing $", () => {
		expect(matchInlineMath("$x^2 $")).toBeNull();
	});

	test("rejects closing $ followed by a digit", () => {
		expect(matchInlineMath("$x$2")).toBeNull();
	});

	test("rejects multi-line spans", () => {
		expect(matchInlineMath("$a\nb$")).toBeNull();
	});


	test("rejects CJK text between dollars (currency-like)", () => {
		expect(matchInlineMath("$100万$很多")).toBeNull();
		expect(matchInlineMath("$价格$")).toBeNull();
	});

	test("accepts CJK inside \\text{} or with operators", () => {
		expect(matchInlineMath("$x=\\text{面积}$")?.tex).toBe("x=\\text{面积}");
	});
	test("rejects empty/whitespace math", () => {
		expect(matchInlineMath("$$")).toBeNull();
	});

	test("single-character math works", () => {
		expect(matchInlineMath("$x$ is small")?.tex).toBe("x");
	});
});

describe("Viewer Markdown", () => {
	const preview = (md: string) => markdownToUnsafeHtml(md, "viewer");

	test("typesets padded and GitHub inline formulas, without changing chat or interpreting prices and literal code", () => {
		const md = "中文 $ x_i^2 $、$`a_b + c`$，`$ c $`，$10 and $20，$HOME or $PATH，\\$5";
		const html = preview(md);
		expect(html.match(/class="katex"/g)).toHaveLength(2);
		expect(html).toContain("<code>$ c $</code>");
		expect(html).toContain("$10 and $20，$HOME or $PATH，$5");
		expect(markdownToUnsafeHtml("$ x_i^2 $")).not.toContain('class="katex"');
	});

	test("keeps alignment rows and blank lines inside standalone display environments", () => {
		const md = String.raw`Proof:
\begin{align*}
x &= a+b \\

  &= 2c
\end{align*}
\begin{equation}E=mc^2\end{equation}

After.`;
		const html = preview(md);
		expect(html.match(/class="katex-display"/g)).toHaveLength(2);
		expect(html).toContain("<p>After.</p>");
		expect(preview("\\begin{align}\nno end\n\n# Next")).toContain("<h1>Next</h1>");
	});

	test("only explicit math fences render as formulas; syntax errors leave the original visible", () => {
		const md = ["```math\n\\sum_i x_i\n```", "~~~latex\n$$x^2$$\n~~~", "```tex\n\\[a+b\\]\n```", "```python\n'$x$'\n```"].join("\n\n");
		const html = preview(md);
		expect(html.match(/class="katex-display"/g)).toHaveLength(3);
		expect(html).toContain('class="hljs language-python"');
		expect(markdownToUnsafeHtml(md)).not.toContain('class="katex"');
		expect(preview("```math\n\\badcommand{x}\n```\n\nNext $x$")).toContain("```math\n\\badcommand{x}\n```");
	});
});

describe("matchDisplayMath", () => {
	test("matches $$…$$", () => {
		const m = matchDisplayMath("$$\\int_0^1 x\\,dx$$ after");
		expect(m).toEqual({ raw: "$$\\int_0^1 x\\,dx$$", tex: "\\int_0^1 x\\,dx", display: true });
	});

	test("matches multi-line display math", () => {
		expect(matchDisplayMath("$$a\\\\\nb$$")?.tex).toBe("a\\\\\nb");
	});

	test("rejects unterminated $$", () => {
		expect(matchDisplayMath("$$x")).toBeNull();
	});

	test("rejects empty display math", () => {
		expect(matchDisplayMath("$$ $$")).toBeNull();
	});
});

describe("backslash delimiters", () => {
	test("matches \\(…\\) inline", () => {
		const m = matchInlineMath("\\(E = mc^2\\) rest");
		expect(m).toEqual({ raw: "\\(E = mc^2\\)", tex: "E = mc^2", display: false });
	});

	test("escaped closers stay inside the formula", () => {
		expect(matchInlineMath(String.raw`\(a\\)b\)`)?.tex).toBe(String.raw`a\\)b`);
		expect(matchDisplayMath(String.raw`\[a\\]b\]`)?.tex).toBe(String.raw`a\\]b`);
	});

	test("marked renders prose and multiline TeX without interpreting code as math", () => {
		const marked = new Marked({ extensions: mathExtensions });
		const source = ["`\\(literal\\)` and \\(x_i\\)", "\\[", "a", "", "+ b", "\\]", "```tex", "\\[x\\]", "```"].join("\n");
		const html = marked.parse(source, { async: false });
		expect(html.match(/class="katex"/g)).toHaveLength(2);
		expect(html).toContain('class="katex-display"');
		expect(html).toContain("<code>\\(literal\\)</code>");
		expect(html).toContain("\\[x\\]");
	});

	test("\\(…\\) accepts CJK-adjacent text and spaces (explicit delimiters)", () => {
		expect(matchInlineMath("\\( 概率 p \\)")?.tex).toBe(" 概率 p ");
	});

	test("rejects unterminated or blank-line-crossing \\(", () => {
		expect(matchInlineMath("\\(x")).toBeNull();
		expect(matchInlineMath("\\(a\n\nb\\)")).toBeNull();
	});

	test("matches \\[…\\] display, multi-line", () => {
		const m = matchDisplayMath("\\[\n\\sum_i x_i\n\\] after");
		expect(m?.tex).toBe("\n\\sum_i x_i\n");
		expect(m?.display).toBe(true);
		expect(m?.raw).toBe("\\[\n\\sum_i x_i\n\\]");
	});

	test("rejects unterminated \\[", () => {
		expect(matchDisplayMath("\\[x$$")).toBeNull();
	});
});
