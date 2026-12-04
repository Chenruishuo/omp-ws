import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CanvasManager, CANVAS_CSP, type SessionCanvas } from "../../src/server/canvas.ts";
import type { CanvasInfo } from "../../src/shared/protocol.ts";

const dirs: string[] = [];
const managers: CanvasManager[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "omp-ws-canvas-"));
	dirs.push(dir);
	return dir;
}

interface Setup {
	manager: CanvasManager;
	canvas: SessionCanvas;
	stateDir: string;
	updates: CanvasInfo[];
	waitForUpdate(afterVersion: number, timeoutMs?: number): Promise<CanvasInfo>;
}

function setup(cwd: string): Setup {
	const stateDir = tempDir();
	const manager = new CanvasManager(stateDir);
	managers.push(manager);
	const updates: CanvasInfo[] = [];
	const waiters: { afterVersion: number; resolve: (info: CanvasInfo) => void }[] = [];
	const canvas = manager.register({
		sessionId: "sess-1",
		token: "tok_canvas_1",
		getCwd: () => cwd,
		onUpdate: info => {
			updates.push(info);
			for (let i = waiters.length - 1; i >= 0; i--) {
				const waiter = waiters[i]!;
				if (info.version > waiter.afterVersion) {
					waiters.splice(i, 1);
					waiter.resolve(info);
				}
			}
		},
	});
	return {
		manager,
		canvas,
		stateDir,
		updates,
		waitForUpdate(afterVersion, timeoutMs = 5000) {
			const existing = updates.find(info => info.version > afterVersion);
			if (existing) return Promise.resolve(existing);
			const { promise, resolve, reject } = Promise.withResolvers<CanvasInfo>();
			waiters.push({ afterVersion, resolve });
			setTimeout(() => reject(new Error("timed out waiting for canvas update")), timeoutMs);
			return promise;
		},
	};
}

afterEach(() => {
	for (const manager of managers.splice(0)) manager.dispose();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("canvas_show", () => {
	test("requires exactly one of html/path", async () => {
		const s = setup(tempDir());
		await expect(s.canvas.show({})).rejects.toThrow(/exactly one/);
		await expect(s.canvas.show({ html: "<p>x</p>", path: "a.html" })).rejects.toThrow(/exactly one/);
	});

	test("inline html is stored and served with the sandbox CSP", async () => {
		const s = setup(tempDir());
		expect(s.canvas.info()).toBeNull();
		const text = await s.canvas.show({ html: "<h1>inline</h1>", title: "Dash" });
		expect(text).toBe("Canvas updated (v1): Dash. The user sees it in the canvas pane.");
		const info = s.canvas.info();
		expect(info?.version).toBe(1);
		expect(info?.url).toBe("/canvas/tok_canvas_1/");
		expect(info?.path).toBeUndefined();

		const res = await s.manager.serve("tok_canvas_1", "");
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Security-Policy")).toBe(CANVAS_CSP);
		expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(await res.text()).toBe("<h1>inline</h1>");

		expect((await s.manager.serve("tok_wrong", "")).status).toBe(404);
		// Replacing the canvas bumps the version.
		await s.canvas.show({ html: "<h1>v2</h1>" });
		expect(s.canvas.info()?.version).toBe(2);
		expect(await (await s.manager.serve("tok_canvas_1", "")).text()).toBe("<h1>v2</h1>");
	});

	test("serving an unknown or never-shown canvas 404s", async () => {
		const s = setup(tempDir());
		expect((await s.manager.serve("tok_canvas_1", "")).status).toBe(404);
	});

	test("path mode serves siblings, rejects .. escapes, live-reloads on change", async () => {
		const cwd = tempDir();
		await mkdir(join(cwd, "report"));
		await Bun.write(join(cwd, "report", "index.html"), "<h1>report v1</h1>");
		await Bun.write(join(cwd, "report", "style.css"), "body{color:red}");
		await Bun.write(join(cwd, "secret.txt"), "top secret");
		const s = setup(cwd);

		// cwd-relative path resolution
		const text = await s.canvas.show({ path: "report/index.html" });
		expect(text).toContain("Canvas updated (v1): index.html");
		const info = s.canvas.info();
		expect(info?.path).toBe(join(cwd, "report", "index.html"));

		const doc = await s.manager.serve("tok_canvas_1", "");
		expect(await doc.text()).toBe("<h1>report v1</h1>");
		expect(doc.headers.get("Content-Security-Policy")).toBe(CANVAS_CSP);

		const asset = await s.manager.serve("tok_canvas_1", "style.css");
		expect(asset.status).toBe(200);
		expect(await asset.text()).toBe("body{color:red}");

		// `..` escapes are rejected before touching the filesystem.
		expect((await s.manager.serve("tok_canvas_1", "../secret.txt")).status).toBe(403);
		expect((await s.manager.serve("tok_canvas_1", "sub/../../secret.txt")).status).toBe(403);
		expect((await s.manager.serve("tok_canvas_1", "missing.css")).status).toBe(404);

		// Watched file change bumps the version (real fs.watch; awaiting the update signal).
		await Bun.write(join(cwd, "report", "index.html"), "<h1>report v2</h1>");
		const updated = await s.waitForUpdate(1);
		expect(updated.version).toBe(2);
		expect(await (await s.manager.serve("tok_canvas_1", "")).text()).toBe("<h1>report v2</h1>");
	});

	test("path mode rejects a missing file", async () => {
		const s = setup(tempDir());
		await expect(s.canvas.show({ path: "/no/such/file.html" })).rejects.toThrow(/not found/);
	});
});
