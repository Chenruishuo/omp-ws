import { describe, expect, test } from "bun:test";
import { matchDisplayMath, matchInlineMath } from "../../web/lib/math.ts";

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
