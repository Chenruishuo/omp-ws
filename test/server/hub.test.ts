import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hub } from "../../src/server/hub.ts";
import { isRecord } from "../../src/shared/messages.ts";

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
});
