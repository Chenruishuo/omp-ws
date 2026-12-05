import { expect, test } from "bun:test";
import type { DisplayMessage } from "../../src/shared/protocol.ts";
import {
	buildPromptHistory,
	canStepHistory,
	INITIAL_HISTORY_NAV,
	isOnFirstLine,
	isOnLastLine,
	stepPromptHistory,
} from "../../web/lib/prompt-history.ts";

test("buildPromptHistory merges global history with authored session turns chronologically and skips synthetic rows", () => {
	const messages: DisplayMessage[] = [
		{ index: 0, editKey: "e0", message: { role: "user", content: "first prompt", timestamp: 100 } },
		{ index: 1, message: { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 110 } },
		{ index: 2, message: { role: "user", content: "agent injected", attribution: "agent", timestamp: 120 } },
		{ index: 3, message: { role: "user", content: "internal", synthetic: true, timestamp: 130 } },
		{
			index: 4,
			editKey: "e4",
			message: { role: "custom", customType: "skill-prompt", attribution: "user", content: "expanded body", details: { name: "review", args: "src" }, timestamp: 140 },
		},
		{ index: 5, editKey: "e5", message: { role: "user", content: [{ type: "text", text: "shared" }], timestamp: 200 } },
	];
	const result = buildPromptHistory(messages, [
		{ text: "older global", at: 50 },
		{ text: "shared", at: 90 },
		{ text: "/btw just asked", at: 300 },
	]);
	expect(result).toEqual(["older global", "first prompt", "/skill:review src", "shared", "/btw just asked"]);
});

test("stepPromptHistory navigates up/down, preserves draft, and never goes out of bounds if live list shrinks", () => {
	const entries = ["one", "two\nline2", "three"];
	const up1 = stepPromptHistory(INITIAL_HISTORY_NAV, "up", "my draft", entries)!;
	expect(up1.text).toBe("three");
	expect(up1.nav.index).toBe(0);
	expect(up1.nav.draft).toBe("my draft");

	const up2 = stepPromptHistory(up1.nav, "up", up1.text, entries)!;
	expect(up2.text).toBe("two\nline2");
	expect(up2.nav.index).toBe(1);

	// Rapid Up steps past multiline entry when cursor stayed at programmatic end, but NOT if user selects text or moves cursor.
	expect(canStepHistory("up", up2.text, up2.text.length, up2.text.length, up2.nav)).toBe(true);
	expect(canStepHistory("up", up2.text, 2, 5, up2.nav)).toBe(false);
	expect(canStepHistory("up", up2.text, 6, 6, up2.nav)).toBe(false);

	// Even if live entries shrink to 1 item mid-navigation, stepping uses the frozen snapshot safely.
	const up3 = stepPromptHistory(up2.nav, "up", up2.text, ["only"])!;
	expect(up3.text).toBe("one");
	expect(stepPromptHistory(up3.nav, "up", up3.text, ["only"])).toBeNull();

	const down1 = stepPromptHistory(up3.nav, "down", up3.text, ["only"])!;
	expect(down1.text).toBe("two\nline2");
	const down2 = stepPromptHistory(down1.nav, "down", down1.text, ["only"])!;
	expect(down2.text).toBe("three");
	const down3 = stepPromptHistory(down2.nav, "down", down2.text, ["only"])!;
	expect(down3.text).toBe("my draft");
	expect(down3.nav).toEqual(INITIAL_HISTORY_NAV);
	expect(stepPromptHistory(down3.nav, "down", down3.text, ["only"])).toBeNull();
});

test("multiline cursor position gates history stepping when editing live text", () => {
	const multi = "line1\nline2\nline3";
	expect(isOnFirstLine(multi, 0, 0)).toBe(true);
	expect(isOnFirstLine(multi, 5, 5)).toBe(true);
	expect(isOnFirstLine(multi, 6, 6)).toBe(false);
	expect(isOnLastLine(multi, multi.length, multi.length)).toBe(true);
	expect(isOnLastLine(multi, 12, 12)).toBe(true);
	expect(isOnLastLine(multi, 11, 11)).toBe(false);

	expect(canStepHistory("up", multi, 8, 8, INITIAL_HISTORY_NAV)).toBe(false);
	expect(canStepHistory("up", multi, 3, 3, INITIAL_HISTORY_NAV)).toBe(true);
	expect(canStepHistory("down", multi, multi.length, multi.length, INITIAL_HISTORY_NAV)).toBe(false);
});
