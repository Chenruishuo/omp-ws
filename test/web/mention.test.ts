import { describe, expect, test } from "bun:test";
import { applyAtMention, findAtMention, formatRelativeRef } from "../../web/lib/mention.ts";

describe("mention helpers", () => {
	test("findAtMention detects @query after start, whitespace, or opening punctuation, and ignores emails", () => {
		expect(findAtMention("@", 1)).toEqual({ start: 0, end: 1, query: "" });
		expect(findAtMention("@src/app", 8)).toEqual({ start: 0, end: 8, query: "src/app" });
		expect(findAtMention("check @web/lib/api.ts please", 21)).toEqual({ start: 6, end: 21, query: "web/lib/api.ts" });
		expect(findAtMention("compare (@a.ts", 14)).toEqual({ start: 9, end: 14, query: "a.ts" });
		// Emails must not trigger @ file completion.
		expect(findAtMention("mail user@example.com", 21)).toBeNull();
		// Whitespace ends a mention.
		expect(findAtMention("@src/app next", 13)).toBeNull();
	});

	test("applyAtMention appends a space for files and keeps directories open for drill-down", () => {
		const m1 = findAtMention("open @src/ap", 12)!;
		expect(applyAtMention("open @src/ap", m1, "src/app.ts")).toEqual({
			text: "open @src/app.ts ",
			cursor: 17,
		});
		// Already followed by whitespace -> no double space.
		const m2 = findAtMention("open @src/ap now", 12)!;
		expect(applyAtMention("open @src/ap now", m2, "src/app.ts")).toEqual({
			text: "open @src/app.ts now",
			cursor: 16,
		});
		// Directory keeps mention open with no trailing space.
		const m3 = findAtMention("inspect @sr", 11)!;
		expect(applyAtMention("inspect @sr", m3, "src/")).toEqual({
			text: "inspect @src/",
			cursor: 13,
		});
	});

	test("formatRelativeRef makes paths under cwd relative and preserves outside absolute paths", () => {
		expect(formatRelativeRef("/repo/src/server/http.ts", "/repo", false)).toBe("src/server/http.ts");
		expect(formatRelativeRef("/repo/src/server", "/repo/", true)).toBe("src/server/");
		expect(formatRelativeRef("/etc/hosts", "/repo", false)).toBe("/etc/hosts");
		expect(formatRelativeRef("/tmp/dir", "/repo", true)).toBe("/tmp/dir/");
	});
});
