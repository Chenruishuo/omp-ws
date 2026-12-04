import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OmpSessionStore } from "../../src/server/omp-sessions.ts";

const ID_A = "01a23f84-0916-7449-9e59-c3276e678e35";
const ID_B = "01a23f56-a352-73ad-972c-d53f2b54db55";

const roots: string[] = [];
afterEach(async () => { for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true }); });

async function makeStore(): Promise<string> {
	const root = join(tmpdir(), `omp-store-${crypto.randomUUID()}`);
	roots.push(root);
	const project = join(root, "-tmp");
	await mkdir(project, { recursive: true });
	const fileA = join(project, `2026-12-04T05-25-47-414Z_${ID_A}.jsonl`);
	await writeFile(
		fileA,
		`${JSON.stringify({ type: "title", title: "Current title" })}\n` +
			`${JSON.stringify({ type: "session", version: 3, id: ID_A, cwd: "/tmp", title: "Fix the parser" })}\n`,
	);
	const fileB = join(project, `2026-12-03T01-00-00-000Z_${ID_B}.jsonl`);
	await writeFile(fileB, `${JSON.stringify({ type: "session", version: 3, id: ID_B, cwd: "/home/u/proj" })}\n`);
	await utimes(fileA, 1001, 1001);
	await utimes(fileB, 1000, 1000);
	// Noise the scanner must skip: no uuid in the name, and a headerless file.
	await writeFile(join(project, "notes.jsonl"), "{}\n");
	await writeFile(join(project, `2026-12-01T00-00-00-000Z_11111111-2222-3333-4444-555555555555.jsonl`), "not json\n");
	return root;
}

describe("OmpSessionStore", () => {
	test("lists sessions newest first with header metadata and lease marks", async () => {
		const root = await makeStore();
		let probed: string[] = [];
		const sessions = await new OmpSessionStore(root).list(async ids => {
			probed = ids;
			return { held: [ID_B], unknown: [] };
		});
		expect(sessions.map(s => s.id)).toEqual([ID_A, ID_B]);
		expect(sessions[0]).toMatchObject({ cwd: "/tmp", title: "Current title", held: false });
		expect(sessions[1]).toMatchObject({ cwd: "/home/u/proj", title: "", held: true });
		expect(probed).toEqual([ID_A, ID_B]);
	});

	test("uses header identity, deduplicates copies, and notices a same-size rename", async () => {
		const root = await makeStore();
		const file = join(root, "-tmp", `2000-01-01T00-00-00Z_${ID_A}.jsonl`);
		const header = JSON.stringify({ type: "session", id: ID_A, cwd: "/copy" });
		await writeFile(join(root, "-tmp", "renamed.jsonl"), JSON.stringify({ type: "session", id: crypto.randomUUID(), cwd: "/not-resolvable" }));
		const write = async (title: string, seconds: number) => {
			await writeFile(file, `${JSON.stringify({ type: "title", title })}\n${header}\n`);
			await utimes(file, seconds, seconds);
		};
		const store = new OmpSessionStore(root);
		await write("Title A", 2000);
		expect((await store.sessions()).filter(s => s.id === ID_A).map(s => s.title)).toEqual(["Title A"]);
		expect((await store.sessions()).some(s => s.cwd === "/not-resolvable")).toBe(false);
		await write("Title B", 2001);
		expect((await store.list(async () => ({ held: [], unknown: [ID_A] })))[0]).toMatchObject({ title: "Title B", cwd: "/copy", held: null });
		expect(await new OmpSessionStore(join(root, "nope")).sessions()).toEqual([]);
	});
});
