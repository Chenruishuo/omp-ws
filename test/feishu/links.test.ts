import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LINK_CODE_ALPHABET, LINK_CODE_TTL_MS, LinkCodes, LinkStore, feishuLinksPath } from "../../src/feishu/links.ts";

describe("link codes", () => {
	test("mints 6-char codes from the unambiguous alphabet", () => {
		const codes = new LinkCodes(() => 0);
		for (let i = 0; i < 20; i++) {
			const code = codes.mint("s1");
			expect(code).toHaveLength(6);
			for (const ch of code) expect(LINK_CODE_ALPHABET).toContain(ch);
		}
	});

	test("consume is one-time and case-insensitive", () => {
		const codes = new LinkCodes(() => 0);
		const code = codes.mint("s1");
		expect(codes.consume(code.toLowerCase())).toBe("s1");
		expect(codes.consume(code)).toBeUndefined();
	});

	test("codes expire after 10 minutes", () => {
		let now = 0;
		const codes = new LinkCodes(() => now);
		const code = codes.mint("s1");
		now = LINK_CODE_TTL_MS + 1;
		expect(codes.consume(code)).toBeUndefined();
	});
});

describe("link store", () => {
	test("persists links atomically and restores them", async () => {
		const dir = await mkdtemp(join(tmpdir(), "omp-ws-links-"));
		const store = new LinkStore(feishuLinksPath(dir));
		await store.load();
		await store.link("oc_chat1", "s1", 42);
		const raw = JSON.parse(await readFile(feishuLinksPath(dir), "utf8"));
		expect(raw).toEqual({ links: [{ chatId: "oc_chat1", sessionId: "s1", linkedAt: 42 }] });

		const reloaded = new LinkStore(feishuLinksPath(dir));
		await reloaded.load();
		expect(reloaded.byChat("oc_chat1")?.sessionId).toBe("s1");
	});

	test("one session per chat and one chat per session: re-link moves", async () => {
		const dir = await mkdtemp(join(tmpdir(), "omp-ws-links-"));
		const store = new LinkStore(feishuLinksPath(dir));
		await store.load();
		await store.link("oc_a", "s1", 1);
		// Same chat, new session: old link removed.
		let removed = await store.link("oc_a", "s2", 2);
		expect(removed.map((l) => l.sessionId)).toEqual(["s1"]);
		// Same session, new chat: moves away from oc_a.
		removed = await store.link("oc_b", "s2", 3);
		expect(removed.map((l) => l.chatId)).toEqual(["oc_a"]);
		expect(store.list()).toHaveLength(1);
		expect(store.bySession("s2")?.chatId).toBe("oc_b");
	});

	test("a corrupt link registry is preserved, not treated as an empty authorization database", async () => {
		const dir = await mkdtemp(join(tmpdir(), "omp-ws-links-"));
		await Bun.write(feishuLinksPath(dir), "{nope");
		const store = new LinkStore(feishuLinksPath(dir));
		await expect(store.load()).rejects.toThrow(/feishu.json/);
		expect(await readFile(feishuLinksPath(dir), "utf8")).toBe("{nope");
	});
});
