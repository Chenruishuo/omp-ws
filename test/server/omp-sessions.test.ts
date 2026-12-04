import { describe, expect, test } from "bun:test";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listOmpSessions } from "../../src/server/omp-sessions.ts";

const ID_A = "01a23f84-0916-7449-9e59-c3276e678e35";
const ID_B = "01a23f56-a352-73ad-972c-d53f2b54db55";

async function makeStore(): Promise<string> {
	const root = join(tmpdir(), `omp-store-${crypto.randomUUID()}`);
	const project = join(root, "-tmp");
	await mkdir(project, { recursive: true });
	const fileA = join(project, `2026-12-04T05-25-47-414Z_${ID_A}.jsonl`);
	await writeFile(
		fileA,
		`${JSON.stringify({ type: "title", title: "ignored precursor" })}\n` +
			`${JSON.stringify({ type: "session", version: 3, id: ID_A, cwd: "/tmp", title: "Fix the parser" })}\n`,
	);
	const fileB = join(project, `2026-12-03T01-00-00-000Z_${ID_B}.jsonl`);
	await writeFile(fileB, `${JSON.stringify({ type: "session", version: 3, id: ID_B, cwd: "/home/u/proj" })}\n`);
	await utimes(fileB, new Date("2026-12-03T01:00:00Z"), new Date("2026-12-03T01:00:00Z"));
	// Noise the scanner must skip: no uuid in the name, and a headerless file.
	await writeFile(join(project, "notes.jsonl"), "{}\n");
	await writeFile(join(project, `2026-12-01T00-00-00-000Z_11111111-2222-3333-4444-555555555555.jsonl`), "not json\n");
	return root;
}

describe("listOmpSessions", () => {
	test("lists sessions newest first with header metadata and lease marks", async () => {
		const root = await makeStore();
		let probed: string[] = [];
		const sessions = await listOmpSessions(10, {
			root,
			probeLeases: ids => {
				probed = ids;
				return Promise.resolve(new Set([ID_B]));
			},
		});
		expect(sessions.map(s => s.id)).toEqual([ID_A, ID_B]);
		expect(sessions[0]).toMatchObject({ cwd: "/tmp", title: "Fix the parser", held: false });
		expect(sessions[1]).toMatchObject({ cwd: "/home/u/proj", title: "", held: true });
		expect(probed).toEqual([ID_A, ID_B]);
	});

	test("respects the limit and tolerates a missing root", async () => {
		const root = await makeStore();
		expect((await listOmpSessions(1, { root, probeLeases: () => Promise.resolve(new Set()) })).length).toBe(1);
		expect(await listOmpSessions(5, { root: join(root, "nope"), probeLeases: () => Promise.resolve(new Set()) })).toEqual([]);
	});
});
