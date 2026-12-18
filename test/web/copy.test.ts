import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { selectionClipboard, toMarkdown } from "../../web/lib/copy.ts";
import { markdownToUnsafeHtml } from "../../web/lib/markdown.ts";

const doc = new Window().document as unknown as Document;

function mount(md: string, mode: "chat" | "viewer" = "chat"): HTMLElement {
	const host = doc.createElement("div");
	host.className = "md";
	host.innerHTML = markdownToUnsafeHtml(md, mode);
	// What the Md component adds to every code block.
	for (const pre of host.querySelectorAll("pre")) {
		const btn = doc.createElement("button");
		btn.className = "code-copy";
		btn.textContent = "copy";
		pre.appendChild(btn);
	}
	doc.body.replaceChildren(host);
	return host;
}

function select(start: Node, startOffset: number, end: Node, endOffset: number): Range {
	const range = doc.createRange();
	range.setStart(start, startOffset);
	range.setEnd(end, endOffset);
	return range;
}

const textIn = (root: Node, needle: string): Text => {
	const walker = doc.createTreeWalker(root, 4);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.nodeValue?.includes(needle)) return node as Text;
	throw new Error(`no text ${needle}`);
};

const SOURCE = [
	"# Title",
	"Some **bold** and *em* with $x^2$, ``a`b`` and [docs](https://e.com).",
	"$$\n\\int_0^1 f(x)\\,dx\n$$",
	"````md\n```js\nx\n```\n````",
	"- one\n  - nested\n- two",
	"3. three\n4. four",
	"| a | b |\n| :---: | ---: |\n| 1 | 2 \\| 3 |",
	"> quoted\n> line two",
].join("\n\n");

test("a whole message copies back to the Markdown it was written as", () => {
	const host = mount(SOURCE);
	const range = doc.createRange();
	range.selectNodeContents(host);
	expect(selectionClipboard(range)?.text).toBe(SOURCE);
	expect(toMarkdown(host)).toBe(SOURCE);
});

test("selecting part of a formula copies the whole formula's LaTeX", () => {
	const host = mount("Energy $E = mc^2$ holds.");
	const inside = host.querySelector(".math-src .mord")!.firstChild!;
	expect(selectionClipboard(select(textIn(host, "Energy"), 2, inside, 1))?.text).toBe("ergy $E = mc^2$");
	expect(selectionClipboard(select(inside, 0, inside, 1))?.text).toBe("$E = mc^2$");
});

test("copying rendered Viewer math preserves its original delimiters and fences", () => {
	const md = ["中文 $ a_i $ and $`x^2`$", "```math\n\\frac{1}{2}\n```", "\\begin{align*}\nx &= y\n\\end{align*}"].join("\n\n");
	const host = mount(md, "viewer");
	expect(host.querySelectorAll(".katex")).toHaveLength(4);
	expect(toMarkdown(host)).toBe(md);
});

test("a selection inside a code block copies its characters only", () => {
	const host = mount("```py\nprint('**x**')\nprint(2)\n```");
	const first = textIn(host.querySelector("pre")!, "print");
	const last = textIn(host.querySelector("pre")!, "2");
	expect(selectionClipboard(select(first, 0, last, 1))?.text).toBe("print('**x**')\nprint(2");
});

test("part of an ordered list keeps its numbers", () => {
	const host = mount("1. alpha\n2. beta\n3. gamma");
	expect(selectionClipboard(select(textIn(host, "beta"), 0, textIn(host, "gamma"), 5))?.text).toBe("2. beta\n3. gamma");
});

test("some rows of a table copy as a table", () => {
	const host = mount("| k | v |\n| --- | --- |\n| a | 1 |\n| b | 2 |");
	expect(selectionClipboard(select(textIn(host, "a"), 0, textIn(host, "2"), 1))?.text).toBe("| a | 1 |\n| --- | --- |\n| b | 2 |");
});

test("a selection outside rendered Markdown keeps the browser's own copy", () => {
	mount("text");
	const plain = doc.createElement("pre");
	plain.textContent = "tool output";
	doc.body.appendChild(plain);
	const range = doc.createRange();
	range.selectNodeContents(plain);
	expect(selectionClipboard(range)).toBeNull();
});

test("the HTML flavor carries LaTeX as written and no UI or styling", () => {
	const host = mount("Area $\\pi r^2$.\n\n```\ncode\n```");
	const range = doc.createRange();
	range.selectNodeContents(host);
	const html = selectionClipboard(range)?.html ?? "";
	expect(html).toContain("Area $\\pi r^2$.");
	expect(html).not.toContain("katex");
	expect(html).not.toContain("class=");
	expect(html).not.toContain("<button");
});

test("text picked from inside one list item, link, or table cell copies as that text", () => {
	const host = mount("3. skip\n4. see [docs](here) for **more**\n\n| k | v |\n| --- | --- |\n| a | b |");
	const label = textIn(host, "docs"), cell = host.querySelectorAll("td")[1]!.firstChild!;
	expect(selectionClipboard(select(label, 1, label, 3))?.text).toBe("oc");
	expect(selectionClipboard(select(cell, 0, cell, 1))?.text).toBe("b");
	// Within the item, formatting the selection crosses is kept; the item's marker is not.
	expect(selectionClipboard(select(textIn(host, "see"), 0, textIn(host, "more"), 4))?.text).toBe("see [docs](here) for **more**");
});

test("plain prose copies as written, without Markdown escapes", () => {
	const host = mount("Rename snake_case_name; it costs $5 if a < b. See https://e.com/x_y");
	expect(toMarkdown(host)).toBe("Rename snake_case_name; it costs $5 if a < b. See https://e.com/x_y");
});

test("a list cut extending into the next paragraph retains its actual first ordinal", () => {
	const host = mount("3. skip\n4. include\n\ntail");
	expect(selectionClipboard(select(textIn(host, "include"), 0, textIn(host, "tail"), 4))?.text).toBe("4. include\n\ntail");
});

test("a multi-row cut does not slide the first selected cell into the previous column", () => {
	const host = mount("| k | v |\n| --- | --- |\n| a | b |\n| c | d |");
	const cells = host.querySelectorAll("td");
	expect(selectionClipboard(select(cells[1]!.firstChild!, 0, cells[3]!.firstChild!, 1))?.text).toBe("|  | b |\n| --- | --- |\n| c | d |");
});

test("copy preserves GFM task states, hard breaks, and inline-code padding", () => {
	const host = mount("- [x] done\n- [ ] next\n\nUse it  \n`  a  `");
	expect(toMarkdown(host)).toBe("- [x] done\n- [ ] next\n\nUse it  \n`  a  `");
});

test("a table formula's escaped pipes survive in both clipboard flavors", () => {
	const source = "| h |\n| --- |\n| $\\|x\\|$ |";
	const host = mount(source), range = doc.createRange();
	range.selectNodeContents(host);
	const payload = selectionClipboard(range)!;
	expect(payload.text).toBe(source);
	expect(payload.html).toContain("<td>$\\|x\\|$</td>");
});

test("a cut inside a paragraph preserves its edge spaces and inline display math", () => {
	const host = mount("Alpha $$x$$ beta gamma");
	const start = textIn(host, "Alpha"), end = textIn(host, "beta");
	expect(selectionClipboard(select(start, 5, end, 6))?.text).toBe(" $$x$$ beta ");
	expect(selectionClipboard(select(end, 0, end, 1))?.text).toBe(" ");
});

test("selecting just a formula in a table cell does not consume its GFM escapes", () => {
	const host = mount("| h |\n| --- |\n| $\\|x\\|$ |");
	const glyph = host.querySelector(".math-src .mord")!;
	const r = doc.createRange();
	r.selectNodeContents(glyph);
	expect(selectionClipboard(r)?.text).toBe("$\\|x\\|$");
});

test("a bracket inside a generated link or image label cannot close the outer label", () => {
	const source = String.raw`[**cost** a\]b](file) and ![x\[y](img.png); [arr[i]](table)`;
	const host = mount(source);
	expect(toMarkdown(host)).toBe(source);
});

test("a document-wide range includes the body Markdown rather than the document head", () => {
	mount("**content**");
	const r = doc.createRange();
	r.selectNode(doc.documentElement);
	expect(selectionClipboard(r)?.text).toBe("**content**");
});
