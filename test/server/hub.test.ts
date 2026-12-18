import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hub } from "../../src/server/hub.ts";
import { isRecord } from "../../src/shared/messages.ts";
import type { MessageEditSource, SessionSummary } from "../../src/shared/protocol.ts";

const FAKE_OMP = new URL("../fixtures/fake-omp.ts", import.meta.url).pathname;

const dirs: string[] = [];
const hubs: Hub[] = [];

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

async function makeHub(stateDir: string, configPath?: string): Promise<Hub> {
	const hub = await Hub.load({
		stateDir,
		ompPath: FAKE_OMP,
		publicUrl: "https://ws.example.test",
		sessionStoreRoot: join(stateDir, "no-omp-store"),
		...(configPath !== undefined ? { configPath } : {}),
		log: () => {},
	});
	hubs.push(hub);
	return hub;
}

afterEach(async () => {
	await Promise.allSettled(hubs.splice(0).map(hub => hub.stop()));
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function move(summary: SessionSummary, cwd: string) {
	return { type: "move" as const, cwd, expectedCwd: summary.cwd, expectedSessionId: summary.ompSessionId, expectedHistoryToken: summary.historyToken };
}

describe("Hub", () => {
	test("create validates cwd and rejects duplicate resume ids", async () => {
		const stateDir = tempDir("omp-ws-hub-");
		const cwd = tempDir("omp-ws-cwd-");
		const hub = await makeHub(stateDir);
		await expect(hub.create({ cwd: "relative/path" })).rejects.toMatchObject({ code: "bad_request" });
		await expect(hub.create({ cwd: join(cwd, "missing") })).rejects.toMatchObject({ code: "bad_request" });
		const handle = await hub.create({ cwd, resumeSessionId: "22222222-2222-4222-8222-222222222222", name: "My Session" });
		expect(handle.summary().title).toBe("My Session");
		expect(handle.summary().status).toBe("dormant");
		await expect(hub.create({ cwd, resumeSessionId: "22222222-2222-4222-8222-222222222222" })).rejects.toMatchObject({ code: "conflict" });
		expect(hub.list()).toHaveLength(1);
		expect(hub.publicUrl()).toBe("https://ws.example.test");
	});

	test("folding is sidebar state only: it never starts omp and survives a reload", async () => {
		const stateDir = tempDir("omp-ws-fold-");
		const cwd = tempDir("omp-ws-cwd-");
		const hub = await makeHub(stateDir);
		const handle = await hub.create({ cwd, name: "Tucked" });
		expect(await handle.command({ type: "fold", folded: true })).toEqual({ folded: true });
		expect(handle.summary()).toMatchObject({ status: "dormant", folded: true });
		await hub.stop();

		const reloaded = await makeHub(stateDir);
		const again = reloaded.get(handle.id)!;
		expect(again.summary()).toMatchObject({ status: "dormant", folded: true });
		await again.command({ type: "fold", folded: false });
		expect(again.summary().folded).toBeUndefined();
		expect(again.summary().status).toBe("dormant");
	});

	test("move preserves a live conversation, follows its new project on wake and reload, and never moves project files", async () => {
		const stateDir = tempDir("omp-ws-move-");
		const cwd = tempDir("omp-ws-src-");
		const target = tempDir("omp-ws-新 项目-");
		await Bun.write(join(cwd, "project.txt"), "original");
		const store = join(stateDir, "native");
		const options = { stateDir, sessionStoreRoot: store, ompPath: FAKE_OMP, childEnv: { FAKE_SESSION_STORE: store } };
		const hub = await Hub.load(options);
		hubs.push(hub);
		const session = await hub.create({ cwd, name: "My conversation" });
		hub.setFeishuLinked(session.id, true);
		const { promise: settled, resolve } = Promise.withResolvers<void>();
		const off = session.subscribe(e => { if (e.kind === "omp" && e.frame.type === "session_settled") resolve(); });
		await session.command({ type: "prompt", text: "SAY keep me" });
		await settled;
		off();
		const before = await session.snapshot();
		const cmd = move(before.summary, target);
		await session.command(cmd);
		const after = await session.snapshot();
		expect(after.summary).toMatchObject({ id: session.id, ompSessionId: before.summary.ompSessionId, title: "My conversation", cwd: target, status: "idle", feishuLinked: true });
		expect(after.messages.map(row => row.message)).toEqual(before.messages.map(row => row.message));
		expect(after.messages[1]?.message.content).toEqual([{ type: "text", text: "keep me" }]);
		expect(after.state?.sessionFile).not.toBe(before.state?.sessionFile);
		expect(after.summary.historyToken).not.toBe(before.summary.historyToken);
		await expect(session.command(cmd)).rejects.toMatchObject({ code: "stale_session" });
		expect(await Bun.file(join(cwd, "project.txt")).text()).toBe("original");
		expect(await Bun.file(join(target, "project.txt")).exists()).toBe(false);
		await session.command({ type: "suspend" });
		await session.command(move(session.summary(), cwd));
		expect(session.summary()).toMatchObject({ cwd, status: "suspended" });
		await hub.stop();
		const restored = await Hub.load(options);
		hubs.push(restored);
		const parked = restored.get(session.id)!;
		expect(parked.summary()).toMatchObject({ cwd, status: "suspended" });
		await parked.command({ type: "wake" });
		expect(parked.currentSnapshot().messages.map(row => row.message)).toEqual(before.messages.map(row => row.message));
	});

	test("move validates the destination and guard without waking a dormant session or disturbing a busy one", async () => {
		const stateDir = tempDir("omp-ws-move-");
		const cwd = tempDir("omp-ws-src-");
		const sessionHub = await makeHub(stateDir);
		const session = await sessionHub.create({ cwd });
		const cmd = move(session.summary(), stateDir);
		for (const path of ["relative", cwd, join(cwd, "missing")]) {
			await expect(session.command({ ...cmd, cwd: path })).rejects.toMatchObject({ code: "bad_request" });
		}
		await expect(session.command({ ...cmd, expectedHistoryToken: "stale" })).rejects.toMatchObject({ code: "stale_session" });
		expect(session.summary()).toMatchObject({ cwd, status: "dormant" });
		await session.command(cmd);
		expect(session.summary()).toMatchObject({ cwd: stateDir, status: "dormant" });
		const scratch = await sessionHub.create({ ephemeral: true });
		await expect(scratch.command(move(scratch.summary(), cwd))).rejects.toMatchObject({ code: "unsupported_command" });
		const { promise: waiting, resolve } = Promise.withResolvers<void>();
		const off = session.subscribe(e => { if (e.kind === "ui_pending" && e.pendingUi.length) resolve(); });
		await session.command({ type: "prompt", text: "UI confirm" });
		await waiting;
		off();
		await expect(session.command(move(session.summary(), cwd))).rejects.toMatchObject({ code: "session_busy" });
		expect(session.summary()).toMatchObject({ cwd: stateDir, status: "waiting", pendingUi: 1 });
		await session.command({ type: "ui_response", response: { id: session.currentSnapshot().pendingUi[0]!.id, confirmed: false } });
	});

	test("move fails closed for missing saved history and unsupported session artifacts", async () => {
		const dir = tempDir("omp-ws-lost-");
		const target = tempDir("omp-ws-target-");
		const hub = await makeHub(dir);
		const handle = await hub.create({ cwd: dir, resumeSessionId: crypto.randomUUID() });
		const cmd = move(handle.summary(), target);
		await expect(handle.command(cmd)).rejects.toMatchObject({ code: "move_failed" });
		const base = join(dir, "no-omp-store", "project", `saved_${handle.id}`);
		mkdirSync(base, { recursive: true });
		await Bun.write(`${base}.jsonl`, JSON.stringify({ type: "session", id: handle.id, cwd: dir }));
		symlinkSync(dir, join(base, "link"));
		await expect(handle.command(cmd)).rejects.toThrow(/link or special file/);
		expect(handle.summary()).toMatchObject({ status: "dormant", cwd: dir });
	});

	test("a failed target startup can be moved back without starting the broken project", async () => {
		const dir = tempDir("omp-ws-move-");
		const bad = tempDir("omp-ws-bad-");
		const store = join(dir, "native");
		const hub = await Hub.load({ stateDir: dir, sessionStoreRoot: store, ompPath: FAKE_OMP, childEnv: { FAKE_SESSION_STORE: store, FAKE_BAD_PROJECT: bad, FAKE_HISTORY_COUNT: "2" } });
		hubs.push(hub);
		const handle = await hub.create({ cwd: dir });
		const before = await handle.snapshot();
		await expect(handle.command(move(before.summary, bad))).rejects.toThrow(/Moved to .*could not restart/);
		expect(handle.summary()).toMatchObject({ cwd: bad, status: "error" });
		await handle.command(move(handle.summary(), dir));
		expect(handle.summary().cwd).toBe(dir);
		await handle.command({ type: "wake" });
		expect(handle.currentSnapshot().messages.map(row => row.message)).toEqual(before.messages.map(row => row.message));
	});

	test("an interrupted move recovers the committed native directory when loading workspace state", async () => {
		const dir = tempDir("omp-ws-reconcile-");
		const target = tempDir("omp-ws-target-");
		const id = crypto.randomUUID();
		await Bun.write(join(dir, "state.json"), JSON.stringify({ version: 1, sessions: [{ id, cwd: dir, movingTo: target, suspended: true }] }));
		await Bun.write(join(dir, "no-omp-store", "project", `saved_${id}.jsonl`), JSON.stringify({ type: "session", id, cwd: target }));
		const hub = await makeHub(dir);
		expect(hub.get(id)?.summary()).toMatchObject({ cwd: target, status: "suspended" });
	});

	test("move refuses a saved conversation in use elsewhere without changing its project", async () => {
		const stateDir = tempDir("omp-ws-move-");
		const cwd = tempDir("omp-ws-src-");
		const store = join(stateDir, "native");
		const hub = await Hub.load({ stateDir, sessionStoreRoot: store, ompPath: FAKE_OMP, childEnv: { FAKE_SESSION_STORE: store, FAKE_LEASE_HELD: "1" } });
		hubs.push(hub);
		const session = await hub.create({ cwd });
		await session.snapshot();
		await session.command({ type: "suspend" });
		await expect(session.command(move(session.summary(), stateDir))).rejects.toMatchObject({ code: "session_busy" });
		expect(session.summary()).toMatchObject({ cwd, status: "suspended" });
	});

	test("a pasted session id adopts its recorded project instead of the dialog's default directory", async () => {
		const dir = tempDir("omp-ws-adopt-");
		const cwd = tempDir("omp-ws-project-");
		const bucket = join(dir, "no-omp-store", "project");
		mkdirSync(bucket, { recursive: true });
		const id = crypto.randomUUID();
		await Bun.write(join(bucket, `2000-01-01T00-00-00Z_${id}.jsonl`), JSON.stringify({ type: "session", id, cwd }) + "\n");
		const hub = await makeHub(dir);
		expect((await hub.create({ cwd: dir, resumeSessionId: id })).summary().cwd).toBe(cwd);
	});

	test("editing a message retains one registration and never offers its source as another resumable session", async () => {
		const dir = tempDir("omp-ws-edit-adopt-");
		const bucket = join(dir, "no-omp-store", "project");
		mkdirSync(bucket, { recursive: true });
		const sourceSessionId = crypto.randomUUID();
		await Bun.write(join(bucket, `2000-01-01T00-00-00Z_${sourceSessionId}.jsonl`), JSON.stringify({ type: "session", id: sourceSessionId, cwd: dir }) + "\n");
		const hub = await makeHub(dir);
		const session = await hub.create({ cwd: dir, resumeSessionId: sourceSessionId });
		const { promise: settled, resolve } = Promise.withResolvers<void>();
		const unsubscribe = session.subscribe(e => { if (e.kind === "omp" && e.frame.type === "session_settled") resolve(); });
		await session.command({ type: "prompt", text: "SAY source" });
		await settled;
		unsubscribe();
		const before = await session.snapshot();
		const row = before.messages[0]!;
		const guard = { sourceSessionId, sourceHistoryToken: before.summary.historyToken };
		const { entryId } = await session.command({ type: "edit_message", ...guard, index: row.index, editKey: row.editKey! }) as MessageEditSource;
		expect(await session.command({ type: "resend_message", ...guard, entryId, text: "SAY revised" })).toEqual({ status: "sent" });
		expect(session.summary().ompSessionId).toBe(sourceSessionId);
		expect(session.currentSnapshot().state?.sessionFile).toBe(before.state?.sessionFile);
		expect(hub.list().map(s => s.id)).toEqual([sourceSessionId]);
		expect((await hub.resumableSessions()).map(s => s.id)).not.toContain(sourceSessionId);
		await expect(hub.create({ cwd: dir, resumeSessionId: sourceSessionId })).rejects.toMatchObject({ code: "conflict" });
	});

	test("a fresh registry advertises recovery without opening an unconfirmed source session", async () => {
		const dir = tempDir("omp-ws-unknown-branch-");
		const id = crypto.randomUUID();
		await Bun.write(join(dir, "state.json"), JSON.stringify({ version: 1, sessions: [{ id, cwd: dir, ompSessionId: id, identityUnconfirmed: true }] }));
		const hub = await makeHub(dir);
		expect(hub.list()).toMatchObject([{ id, status: "dormant", historyRecovery: "resume" }]);
		await expect(hub.get(id)!.snapshot()).rejects.toMatchObject({ code: "stale_session" });
		expect((await hub.create({ cwd: dir, resumeSessionId: id })).id).not.toBe(id);
	});

	test("a known branch with a missing transcript can be reloaded after restart", async () => {
		const dir = tempDir("omp-ws-known-branch-");
		const id = crypto.randomUUID(), ompSessionId = crypto.randomUUID();
		await Bun.write(join(dir, "state.json"), JSON.stringify({ version: 1, sessions: [{ id, ompSessionId, cwd: dir, branchHistoryPending: true }] }));
		const hub = await makeHub(dir);
		expect(hub.list()).toMatchObject([{ id, ompSessionId, status: "dormant", historyRecovery: "reload" }]);
		const result = await hub.get(id)!.command({ type: "reload_history" });
		expect(result).toEqual({ sessionId: ompSessionId, historyToken: hub.get(id)!.currentSnapshot().summary.historyToken });
		expect(hub.get(id)!.summary().historyRecovery).toBeUndefined();
	});

	test("hidden /btw topics survive a restart and drop malformed ids", async () => {
		const dir = tempDir("omp-ws-hidden-btw-");
		const id = crypto.randomUUID();
		await Bun.write(join(dir, "state.json"), JSON.stringify({ version: 1, sessions: [{ id, cwd: dir, ompSessionId: id, hiddenBtw: ["btw-1", 7, "", "btw-2"] }] }));
		const hub = await makeHub(dir);
		expect(hub.get(id)!.currentSnapshot().btwHidden).toEqual(["btw-1", "btw-2"]);
	});

	test("persists state.json and restores sessions as dormant; lazy respawn works", async () => {
		const stateDir = tempDir("omp-ws-hub-");
		const cwd = tempDir("omp-ws-cwd-");
		const hub = await makeHub(stateDir);
		const handle = await hub.create({ cwd, name: "Persisted", preset: "fast", model: "fake/fake-model-1", thinkingLevel: "low" });
		const id = handle.id;
		await hub.stop(); // flushes the debounced write and closes children

		const raw: unknown = JSON.parse(await Bun.file(join(stateDir, "state.json")).text());
		if (!isRecord(raw) || !Array.isArray(raw.sessions)) throw new Error("bad state.json");
		expect(raw.version).toBe(1);
		const entry: unknown = raw.sessions[0];
		if (!isRecord(entry)) throw new Error("bad session entry");
		expect(entry.id).toBe(id);
		expect(entry.ompSessionId).toBe(id);
		expect(entry.cwd).toBe(cwd);
		expect(entry.preset).toBe("fast");
		expect(typeof entry.canvasToken).toBe("string");

		const restored = await makeHub(stateDir);
		const again = restored.get(id);
		expect(again).toBeDefined();
		expect(again?.summary().status).toBe("dormant");
		expect(again?.summary().title).toBe("Persisted");
		// Lazy respawn: snapshot spawns the fake omp and resolves with a live session.
		const snapshot = await again!.snapshot();
		expect(snapshot.summary.status).toBe("idle");
		expect(await restored.recentCwds()).toEqual([cwd]);
	});

	test("onSessionsChanged fires debounced with full summaries", async () => {
		const stateDir = tempDir("omp-ws-hub-");
		const cwd = tempDir("omp-ws-cwd-");
		const hub = await makeHub(stateDir);
		const { promise, resolve } = Promise.withResolvers<number>();
		hub.onSessionsChanged(sessions => resolve(sessions.length));
		await hub.create({ cwd });
		expect(await promise).toBe(1);
	});

	test("registerCommand wins over the built-in link fallback", async () => {
		const stateDir = tempDir("omp-ws-hub-");
		const cwd = tempDir("omp-ws-cwd-");
		const hub = await makeHub(stateDir);
		const handle = await hub.create({ cwd });

		const fallback = hub.resolveCommand("link");
		expect(fallback).toBeDefined();
		const notice = await fallback!(handle, "", { kind: "web" });
		expect(notice).toContain("secrets/feishu.env");
		expect(notice).toContain("FEISHU_APP_ID");
		expect(hub.resolveCommand("unlink")).toBeDefined();
		expect(hub.resolveCommand("nope")).toBeUndefined();

		hub.registerCommand("link", async () => "linked!");
		const registered = hub.resolveCommand("link");
		expect(await registered!(handle, "", { kind: "web" })).toBe("linked!");
	});

	test("setFeishuLinked reflects in the summary", async () => {
		const stateDir = tempDir("omp-ws-hub-");
		const cwd = tempDir("omp-ws-cwd-");
		const hub = await makeHub(stateDir);
		const handle = await hub.create({ cwd });
		expect(handle.summary().feishuLinked).toBeUndefined();
		hub.setFeishuLinked(handle.id, true);
		expect(handle.summary().feishuLinked).toBe(true);
		hub.setFeishuLinked(handle.id, false);
		expect(handle.summary().feishuLinked).toBeUndefined();
	});

	test("presets come from the injected config.yml", async () => {
		const stateDir = tempDir("omp-ws-hub-");
		const configPath = join(stateDir, "config.yml");
		await Bun.write(
			configPath,
			[
				"modelRoles:",
				"  default: prov/model-a:high",
				"modelPresets:",
				"  fast:",
				"    modelRoles:",
				"      default: prov/model-b",
				"    defaultThinkingLevel: low",
				"  deep:",
				"    defaultThinkingLevel: high",
				"",
			].join("\n"),
		);
		const hub = await makeHub(stateDir, configPath);
		const presets = await hub.presets();
		expect(presets.defaultModel).toBe("prov/model-a:high");
		expect(presets.presets).toEqual([
			{ name: "fast", defaultModel: "prov/model-b", thinkingLevel: "low" },
			{ name: "deep", thinkingLevel: "high" },
		]);
		expect(presets.home.length).toBeGreaterThan(0);
	});

	test("presets handle a missing config file", async () => {
		const stateDir = tempDir("omp-ws-hub-");
		const hub = await makeHub(stateDir, join(stateDir, "no-such-config.yml"));
		const presets = await hub.presets();
		expect(presets.presets).toEqual([]);
		expect(presets.defaultModel).toBeUndefined();
	});

	test("close() forgets the session", async () => {
		const stateDir = tempDir("omp-ws-hub-");
		const cwd = tempDir("omp-ws-cwd-");
		const hub = await makeHub(stateDir);
		const handle = await hub.create({ cwd });
		await hub.close(handle.id);
		expect(hub.get(handle.id)).toBeUndefined();
		expect(hub.list()).toHaveLength(0);
	});

	test("persists suspended flag to state.json immediately before suspend resolves", async () => {
		const stateDir = tempDir("omp-ws-hub-susp-");
		const cwd = tempDir("omp-ws-cwd-susp-");
		const hub = await makeHub(stateDir);
		const handle = await hub.create({ cwd, name: "Sleepy" });
		await handle.command({ type: "suspend" });
		expect(handle.summary().status).toBe("suspended");
		// Read state.json immediately before hub.stop() to verify durable flush.
		const persisted = JSON.parse(await Bun.file(join(stateDir, "state.json")).text()) as { sessions: { id: string; suspended?: boolean }[] };
		expect(persisted.sessions.find(s => s.id === handle.id)?.suspended).toBe(true);
		await hub.stop();

		const reloaded = await makeHub(stateDir);
		const again = reloaded.get(handle.id);
		expect(again?.summary().status).toBe("suspended");
		expect(again?.summary().title).toBe("Sleepy");
	});

	test("ephemeral sessions use an isolated scratch dir, omit state.json persistence, and clean up on close and reload", async () => {
		const stateDir = tempDir("omp-ws-hub-ephem-");
		const hub = await makeHub(stateDir);
		const handle = await hub.create({ ephemeral: true });
		const sum = handle.summary();
		expect(sum.ephemeral).toBe(true);
		expect(sum.title).toBe("Temp chat");
		expect(sum.cwd).toBe(join(stateDir, "scratch", handle.id));
		// Scratch directory exists and can hold temp files.
		const scratchFile = join(sum.cwd, "note.txt");
		await Bun.write(scratchFile, "ephemeral scratch\n");
		expect(await Bun.file(scratchFile).exists()).toBe(true);

		// Spawning runs omp with --no-session and cleanly reaches idle.
		const snap = await handle.snapshot();
		expect(snap.summary.status).toBe("idle");
		expect(snap.summary.ephemeral).toBe(true);
		expect(snap.state?.sessionFile).toBeUndefined();

		// Suspend and restart are rejected for ephemeral sessions.
		await expect(handle.command({ type: "suspend" })).rejects.toThrow(/Ephemeral sessions cannot be suspended/);
		await expect(handle.command({ type: "restart" })).rejects.toThrow(/Ephemeral sessions cannot be restarted/);

		// Ephemeral sessions are NOT persisted to state.json even after stop/reload.
		const normalCwd = tempDir("omp-ws-cwd-normal-");
		const normal = await hub.create({ cwd: normalCwd, name: "KeepMe" });
		await hub.close(handle.id);
		expect(await Bun.file(scratchFile).exists()).toBe(false);

		// Create another ephemeral session and leave it open across stop + reload; it must vanish and sweep scratch/.
		const handle2 = await hub.create({ ephemeral: true });
		await Bun.write(join(handle2.summary().cwd, "leftover.txt"), "bye\n");
		await hub.stop();
		const persisted = JSON.parse(await Bun.file(join(stateDir, "state.json")).text()) as { sessions: { id: string }[] };
		expect(persisted.sessions.map(s => s.id)).toEqual([normal.id]);
		expect(await Bun.file(join(handle2.summary().cwd, "leftover.txt")).exists()).toBe(false);

		// Even an orphaned scratch/ dir left by a crash is cleaned on Hub.load().
		const orphan = join(stateDir, "scratch", "orphaned-dir", "junk.txt");
		await Bun.write(orphan, "junk");
		const reloaded = await makeHub(stateDir);
		expect(reloaded.list().map(s => s.id)).toEqual([normal.id]);
		expect(await Bun.file(orphan).exists()).toBe(false);
	});
});
