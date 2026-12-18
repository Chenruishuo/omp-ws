import { describe, expect, test } from "bun:test";
import { imageSrc, parseLink, resolvePath, splitLineSpec } from "../../web/lib/links.ts";
import { markdownToUnsafeHtml } from "../../web/lib/markdown.ts";

const CWD = "/home/user/project";

describe("parseLink", () => {
	test("http(s) is external", () => {
		expect(parseLink("https://example.com/a?b=1", CWD)).toEqual({ kind: "external", href: "https://example.com/a?b=1" });
		expect(parseLink("http://localhost:3000/", CWD)).toEqual({ kind: "external", href: "http://localhost:3000/" });
	});

	test("diff:HEAD:path", () => {
		expect(parseLink("diff:HEAD:src/app.py", CWD)).toEqual({ kind: "diff", rev: "HEAD", path: "src/app.py" });
	});

	test("diff:HEAD (whole tree)", () => {
		expect(parseLink("diff:HEAD", CWD)).toEqual({ kind: "diff", rev: "HEAD" });
	});

	test("diff:<sha> and diff:<sha>:path", () => {
		expect(parseLink("diff:abc1234", CWD)).toEqual({ kind: "diff", rev: "abc1234" });
		expect(parseLink("diff:abc1234:web/main.tsx", CWD)).toEqual({ kind: "diff", rev: "abc1234", path: "web/main.tsx" });
	});

	test("diff:a..b[:path]", () => {
		expect(parseLink("diff:main..dev", CWD)).toEqual({ kind: "diff", rev: "main..dev" });
		expect(parseLink("diff:v1..v2:lib/x.ts", CWD)).toEqual({ kind: "diff", rev: "v1..v2", path: "lib/x.ts" });
	});

	test("file:///abs with #L range", () => {
		expect(parseLink("file:///etc/hosts", CWD)).toEqual({ kind: "file", path: "/etc/hosts" });
		expect(parseLink("file:///a/b.py#L10-L20", CWD)).toEqual({ kind: "file", path: "/a/b.py", line: 10, endLine: 20 });
		expect(parseLink("file:///a/b.py#L7", CWD)).toEqual({ kind: "file", path: "/a/b.py", line: 7 });
	});

	test("absolute path with :line specs", () => {
		expect(parseLink("/abs/path/app.py:42", CWD)).toEqual({ kind: "file", path: "/abs/path/app.py", line: 42 });
		expect(parseLink("/abs/path/app.py:10-20", CWD)).toEqual({ kind: "file", path: "/abs/path/app.py", line: 10, endLine: 20 });
		expect(parseLink("/abs/path/app.py#L10-L20", CWD)).toEqual({ kind: "file", path: "/abs/path/app.py", line: 10, endLine: 20 });
		expect(parseLink("/abs/path/app.py", CWD)).toEqual({ kind: "file", path: "/abs/path/app.py" });
	});

	test("cwd-relative paths resolve against the session cwd", () => {
		expect(parseLink("src/app.py:42", CWD)).toEqual({ kind: "file", path: `${CWD}/src/app.py`, line: 42 });
		expect(parseLink("./src/app.py:7", CWD)).toEqual({ kind: "file", path: `${CWD}/src/app.py`, line: 7 });
		expect(parseLink("../other/x.ts", CWD)).toEqual({ kind: "file", path: "/home/user/other/x.ts" });
	});

	for (const mode of ["chat", "viewer"] as const) {
		test(`${mode} turns Markdown URLs back into local Unicode filenames before interpreting the project prefix`, () => {
			const html = markdownToUnsafeHtml("[notes](<项目/思考/信任 与协作.md#L40-L51>)", mode);
			const href = html.match(/href="([^"]+)"/)![1]!;
			const base = mode === "chat" ? "/data/项目" : "/data/项目/notes";
			expect(parseLink(href, base, "/data/项目")).toEqual({ kind: "file", path: `${base}/项目/思考/信任 与协作.md`,
				fallbackPath: "/data/项目/思考/信任 与协作.md", line: 40, endLine: 51 });
		});
	}

	test("decode local paths once and keep literal delimiter characters, percent signs and external URLs", () => {
		for (const lead of ["", "file://"]) {
			expect(parseLink(`${lead}/a/%E4%B8%AD%20%23L12%3A42`, CWD)).toEqual({ kind: "file", path: "/a/中 #L12:42" });
		}
		expect(parseLink("bad%ZZ/%E6%96%87%2520%20a+b.md:7", CWD)).toEqual({ kind: "file", path: `${CWD}/bad%ZZ/文%20 a+b.md`, line: 7 });
		expect(parseLink("%FF%FE.md", CWD)).toEqual({ kind: "file", path: `${CWD}/%FF%FE.md` });
		expect(parseLink("x%00y", CWD)).toBeNull();
		expect(parseLink("diff:HEAD:%E6%96%87%20x.md", CWD)).toEqual({ kind: "diff", path: "文 x.md", rev: "HEAD" });
		const url = "https://example.com/%E6%96%87%20a#L3";
		expect(parseLink(url, CWD)).toEqual({ kind: "external", href: url });
	});

	test("a redundant relative prefix has one fallback; explicit, parent, and unrelated paths do not", () => {
		expect(parseLink("./project/Thinking/", CWD)).toEqual({ kind: "file", path: `${CWD}/project/Thinking`, fallbackPath: `${CWD}/Thinking` });
		for (const href of [`${CWD}/project/doc`, `file://${CWD}/project/doc`, "project1/doc", "project/../doc", "project/%2e%2e/doc", "../project/doc"]) {
			expect(parseLink(href, CWD)).not.toHaveProperty("fallbackPath");
		}
		expect(parseLink("project/README.md", "/tmp/other", CWD)).toEqual({ kind: "file", path: "/tmp/other/project/README.md" });
	});

	test("in-page anchors and unknown schemes are ignored", () => {
		expect(parseLink("#section", CWD)).toBeNull();
		expect(parseLink("vscode://file/x", CWD)).toBeNull();
		expect(parseLink("", CWD)).toBeNull();
	});

	test("mailto stays external", () => {
		expect(parseLink("mailto:a@b.c", CWD)).toEqual({ kind: "external", href: "mailto:a@b.c" });
	});
});

describe("splitLineSpec", () => {
	test("plain path untouched", () => {
		expect(splitLineSpec("/a/b.txt")).toEqual({ rest: "/a/b.txt" });
	});
	test("#L10-20 variant", () => {
		expect(splitLineSpec("/a.py#L10-20")).toEqual({ rest: "/a.py", line: 10, endLine: 20 });
	});
	test("colon range", () => {
		expect(splitLineSpec("a.py:1-9")).toEqual({ rest: "a.py", line: 1, endLine: 9 });
	});
});

describe("resolvePath", () => {
	test("normalizes . and ..", () => {
		expect(resolvePath("/a/b", "../c/./d")).toBe("/a/c/d");
		expect(resolvePath("/a/b/", "c")).toBe("/a/b/c");
		expect(resolvePath("/a", "/x/y")).toBe("/x/y");
	});
});

describe("imageSrc", () => {
	test("local absolute path goes through /api/fs/raw", () => {
		expect(imageSrc("/tmp/plot.png", CWD)).toBe(`/api/fs/raw?path=${encodeURIComponent("/tmp/plot.png")}`);
	});
	test("relative path resolves against cwd", () => {
		expect(imageSrc("img/a.png", CWD)).toBe(`/api/fs/raw?path=${encodeURIComponent(`${CWD}/img/a.png`)}`);
	});
	test("an encoded local image name is decoded once before building the API URL", () => {
		const name = "图 解+%20.svg";
		const url = new URL(imageSrc(`images/${encodeURIComponent(name)}`, CWD), "http://localhost");
		expect(url.searchParams.get("path")).toBe(`${CWD}/images/${name}`);
		expect(url.searchParams.get("render")).toBe("1");
	});
	test("http and data pass through", () => {
		expect(imageSrc("https://x/y.png", CWD)).toBe("https://x/y.png");
		expect(imageSrc("data:image/png;base64,AAA", CWD)).toBe("data:image/png;base64,AAA");
	});
});
