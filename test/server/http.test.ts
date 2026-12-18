import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth } from "../../src/server/auth.ts";
import { Hub } from "../../src/server/hub.ts";
import { startHttpServer, type HttpServer } from "../../src/server/http.ts";
import { isRecord } from "../../src/shared/messages.ts";
import type { ServerFrame } from "../../src/shared/protocol.ts";

const FAKE_OMP = new URL("../fixtures/fake-omp.ts", import.meta.url).pathname;

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

interface Stack {
	hub: Hub;
	http: HttpServer;
	port: number;
	base: string;
}

async function makeStack(password?: string, distDir?: string, childEnv?: Record<string, string>): Promise<Stack> {
	const stateDir = tempDir("omp-ws-http-");
	const hub = await Hub.load({ stateDir, ompPath: FAKE_OMP, sessionStoreRoot: join(stateDir, "sessions"), log: () => {}, ...(childEnv ? { childEnv } : {}) });
	const auth = new Auth({ ...(password !== undefined ? { password } : {}), listenHost: "127.0.0.1" });
	const http = startHttpServer({ hub, auth, hostname: "127.0.0.1", port: 0, version: "test", distDir: distDir ?? join(stateDir, "no-dist"), log: () => {} });
	cleanups.push(async () => {
		await http.stop();
		await hub.stop();
	});
	const port = http.port;
	return { hub, http, port, base: `http://127.0.0.1:${port}` };
}

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Raw HTTP/1.1 request so tests can send arbitrary Host headers. */
async function rawRequest(port: number, requestLines: string[]): Promise<string> {
	const { promise, resolve } = Promise.withResolvers<string>();
	let data = "";
	await Bun.connect({
		hostname: "127.0.0.1",
		port,
		socket: {
			open(socket) {
				socket.write(`${requestLines.join("\r\n")}\r\n\r\n`);
			},
			data(_socket, chunk) {
				data += chunk.toString();
			},
			close() {
				resolve(data);
			},
			error() {
				resolve(data);
			},
		},
	});
	return promise;
}

interface WsHarness {
	ws: WebSocket;
	frames: ServerFrame[];
	waitForFrame(predicate: (frame: ServerFrame) => boolean, timeoutMs?: number): Promise<ServerFrame>;
	opened: Promise<void>;
	closedOrFailed: Promise<void>;
}

function openWs(url: string, headers?: Record<string, string>): WsHarness {
	// Bun's WebSocket client accepts an options object with custom headers
	// (cookie, origin); the DOM lib typing only knows the protocols overload.
	const BunWebSocket = WebSocket as unknown as new (url: string, options?: { headers?: Record<string, string> }) => WebSocket;
	const ws = new BunWebSocket(url, headers ? { headers } : undefined);
	const frames: ServerFrame[] = [];
	const waiters: { predicate: (frame: ServerFrame) => boolean; resolve: (frame: ServerFrame) => void }[] = [];
	const { promise: opened, resolve: resolveOpen } = Promise.withResolvers<void>();
	const { promise: closedOrFailed, resolve: resolveClosed } = Promise.withResolvers<void>();
	ws.addEventListener("open", () => resolveOpen());
	ws.addEventListener("close", () => resolveClosed());
	ws.addEventListener("error", () => resolveClosed());
	ws.addEventListener("message", event => {
		const parsed: unknown = JSON.parse(String(event.data));
		if (!isRecord(parsed) || typeof parsed.t !== "string") return;
		const frame = parsed as ServerFrame;
		frames.push(frame);
		for (let i = waiters.length - 1; i >= 0; i--) {
			const waiter = waiters[i]!;
			if (waiter.predicate(frame)) {
				waiters.splice(i, 1);
				waiter.resolve(frame);
			}
		}
	});
	return {
		ws,
		frames,
		opened,
		closedOrFailed,
		waitForFrame(predicate, timeoutMs = 5000) {
			const existing = frames.find(predicate);
			if (existing) return Promise.resolve(existing);
			const { promise, resolve, reject } = Promise.withResolvers<ServerFrame>();
			waiters.push({ predicate, resolve });
			setTimeout(() => reject(new Error("timed out waiting for ws frame")), timeoutMs);
			return promise;
		},
	};
}

describe("http server", () => {
	test("health, 404 and SPA placeholder", async () => {
		const s = await makeStack();
		const health = await fetch(`${s.base}/api/health`);
		expect(health.status).toBe(200);
		expect(await health.json()).toEqual({ ok: true, version: "test" });
		expect((await fetch(`${s.base}/api/nope`)).status).toBe(404);
		const spa = await fetch(`${s.base}/some/client/route`);
		expect(spa.status).toBe(200);
		expect(await spa.text()).toContain("bun run build:web");
	});

	test("public bundles negotiate gzip, reject stale validators after a rebuild, and leave API data uncached", async () => {
		const dist = tempDir("omp-ws-static-"), file = join(dist, "main.js");
		const body = "console.log(1);\n".repeat(100);
		await Bun.write(file, body);
		await Bun.write(`${file}.gz`, Bun.gzipSync(Buffer.from(body)));
		const s = await makeStack(undefined, dist);
		const get = (headers: Record<string, string>) => fetch(`${s.base}/main.js`, { headers });
		const zipped = await get({ "Accept-Encoding": "gzip" });
		expect(zipped.headers.get("Content-Encoding")).toBe("gzip");
		expect(zipped.headers.get("Content-Type")).toContain("javascript");
		expect(zipped.headers.get("Vary")).toBe("Accept-Encoding");
		expect(await zipped.text()).toBe(body);
		for (const encoding of ["*;q=1, gzip;q=0", "gzip;q=0.1, identity;q=1"]) {
			const plain = await get({ "Accept-Encoding": encoding });
			expect(plain.headers.get("Content-Encoding")).toBeNull();
			expect(await plain.text()).toBe(body);
		}
		const etag = zipped.headers.get("ETag")!;
		const cached = await get({ "If-None-Match": `"other", ${etag}` });
		expect(cached.status).toBe(304);
		expect(await cached.text()).toBe("");
		await Bun.write(file, "changed!");
		const updated = await get({ "Accept-Encoding": "gzip", "If-None-Match": etag });
		expect(await updated.text()).toBe("changed!");
		expect(updated.headers.get("Content-Encoding")).toBeNull();
		expect(updated.headers.get("ETag")).not.toBe(etag);
		const api = await fetch(`${s.base}/api/sessions`, { headers: { "If-None-Match": "*" } });
		expect(api.status).toBe(200);
		expect(api.headers.get("Cache-Control")).toContain("no-store");
	});

	test("Host check returns 421 for non-loopback hosts, even without a password", async () => {
		const s = await makeStack();
		const evil = await rawRequest(s.port, ["GET /api/health HTTP/1.1", "Host: evil.example.com", "Connection: close"]);
		expect(evil).toContain("421");
		const good = await rawRequest(s.port, ["GET /api/health HTTP/1.1", "Host: localhost:9999", "Connection: close"]);
		expect(good).toContain("200");
		const ip = await rawRequest(s.port, ["GET /api/health HTTP/1.1", "Host: 127.0.0.1", "Connection: close"]);
		expect(ip).toContain("200");
	});

	test("Origin check returns 403 for cross-origin non-GET requests", async () => {
		const s = await makeStack();
		const res = await fetch(`${s.base}/api/sessions`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: "http://evil.example.com" },
			body: JSON.stringify({ cwd: "/tmp" }),
		});
		expect(res.status).toBe(403);
		// Same-origin and absent Origin pass.
		const sameOrigin = await fetch(`${s.base}/api/presets`, { headers: { Origin: s.base } });
		expect(sameOrigin.status).toBe(200);
	});

	test("WS upgrade with a foreign Origin is rejected", async () => {
		const s = await makeStack();
		const ws = openWs(`ws://127.0.0.1:${s.port}/ws`, { origin: "http://evil.example.com" });
		await ws.closedOrFailed;
		expect(ws.frames).toHaveLength(0);
	});

	test("session lifecycle over REST + WS: create, subscribe, prompt, events", async () => {
		const s = await makeStack();
		const cwd = tempDir("omp-ws-cwd-");
		const created = await fetch(`${s.base}/api/sessions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ cwd, name: "Via REST" }),
		});
		expect(created.status).toBe(201);
		const summary: unknown = await created.json();
		if (!isRecord(summary) || typeof summary.id !== "string") throw new Error("bad summary");
		expect(summary.title).toBe("Via REST");
		expect(summary.status).toBe("dormant");

		const listed: unknown = await (await fetch(`${s.base}/api/sessions`)).json();
		expect(Array.isArray(listed) && listed.length).toBe(1);

		const ws = openWs(`ws://127.0.0.1:${s.port}/ws`);
		await ws.opened;
		const hello = await ws.waitForFrame(f => f.t === "hello");
		if (hello.t !== "hello") throw new Error("unreachable");
		expect(hello.user).toEqual({ authenticated: true, passwordRequired: false });
		await ws.waitForFrame(f => f.t === "sessions");

		ws.ws.send(JSON.stringify({ t: "subscribe", sessionId: summary.id }));
		const snapshot = await ws.waitForFrame(f => f.t === "snapshot");
		if (snapshot.t !== "snapshot") throw new Error("unreachable");
		expect(snapshot.snapshot.summary.status).toBe("idle");

		const { ompSessionId: expectedSessionId, historyToken: expectedHistoryToken } = snapshot.snapshot.summary;
		for (const [reqId, partialGuard] of [["unguarded", {}], ["old-client", { expectedSessionId }], ["token-only", { expectedHistoryToken }]] as const) {
			ws.ws.send(JSON.stringify({ t: "cmd", reqId, sessionId: summary.id, cmd: { type: "prompt", text: "not admitted", ...partialGuard } }));
			expect(await ws.waitForFrame(f => f.t === "cmd_result" && f.reqId === reqId)).toMatchObject({ ok: false, code: "stale_session" });
		}
		ws.ws.send(JSON.stringify({ t: "cmd", reqId: "r1", sessionId: summary.id, cmd: { type: "prompt", text: "SAY over websocket", expectedSessionId, expectedHistoryToken } }));
		const result = await ws.waitForFrame(f => f.t === "cmd_result" && f.reqId === "r1");
		if (result.t !== "cmd_result") throw new Error("unreachable");
		expect(result.ok).toBe(true);
		await ws.waitForFrame(
			f => f.t === "event" && f.event.kind === "message" && JSON.stringify(f.event).includes("over websocket"),
		);

		ws.ws.send(JSON.stringify({ t: "ping" }));
		await ws.waitForFrame(f => f.t === "pong");

		// cmd on an unknown session fails with a coded cmd_result.
		ws.ws.send(JSON.stringify({ t: "cmd", reqId: "r2", sessionId: "nope", cmd: { type: "abort" } }));
		const missing = await ws.waitForFrame(f => f.t === "cmd_result" && f.reqId === "r2");
		if (missing.t !== "cmd_result") throw new Error("unreachable");
		expect(missing.ok).toBe(false);
		ws.ws.close();

		const url = `${s.base}/api/sessions/${summary.id}`;
		expect((await fetch(url, { method: "DELETE" })).status).toBe(415);
		expect(s.hub.get(summary.id)).toBeDefined();
		const deleted = await fetch(url, { method: "DELETE", headers: { "Content-Type": "application/json" } });
		expect(deleted.status).toBe(200);
	});

	test("fs and git routes answer", async () => {
		const s = await makeStack();
		const dir = tempDir("omp-ws-fs-");
		await Bun.write(join(dir, "hello.py"), "print('hi')\n");
		const read: unknown = await (await fetch(`${s.base}/api/fs/read?path=${encodeURIComponent(join(dir, "hello.py"))}`)).json();
		if (!isRecord(read)) throw new Error("bad read");
		expect(read.kind).toBe("text");
		expect(read.language).toBe("python");
		expect(read.text).toBe("print('hi')\n");

		const list: unknown = await (await fetch(`${s.base}/api/fs/list?path=${encodeURIComponent(dir)}`)).json();
		if (!isRecord(list) || !Array.isArray(list.entries)) throw new Error("bad listing");
		expect(list.entries).toHaveLength(1);

		expect((await fetch(`${s.base}/api/fs/read?path=relative.txt`)).status).toBe(400);
		expect((await fetch(`${s.base}/api/git/status?cwd=${encodeURIComponent(dir)}`)).status).toBe(404);

		const raw = await fetch(`${s.base}/api/fs/raw?path=${encodeURIComponent(join(dir, "hello.py"))}`);
		expect(raw.headers.get("X-Content-Type-Options")).toBe("nosniff");
		const filename = "报告 (1)'*.html";
		const attached = join(dir, filename);
		await Bun.write(attached, "<b>hello</b>");
		const download = await fetch(`${s.base}/api/fs/raw?render=1&download=1&path=${encodeURIComponent(attached)}`);
		expect(download.headers.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A%20%281%29%27%2A.html");
		expect(download.headers.get("Content-Security-Policy")).toContain("sandbox");
		expect(download.headers.get("Cache-Control")).toContain("no-store");
		expect(await download.text()).toBe("<b>hello</b>");
	});

	test("POST /api/fs/mkdir creates one child folder and rejects invalid or colliding names", async () => {
		const s = await makeStack();
		const dir = tempDir("omp-ws-mkdir-");
		await Bun.write(join(dir, "keep.txt"), "original");
		const mkdirReq = (parent: unknown, name: unknown) =>
			fetch(`${s.base}/api/fs/mkdir`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ parent, name }),
			});

		const ok = await mkdirReq(dir, "新建 文件夹");
		expect(ok.status).toBe(201);
		expect(await ok.json()).toEqual({ path: join(dir, "新建 文件夹") });
		expect(existsSync(join(dir, "新建 文件夹"))).toBe(true);

		// Duplicate folder and existing file both fail without clobbering.
		const dup = await mkdirReq(dir, "新建 文件夹");
		expect(dup.status).toBe(409);
		expect(typeof (await dup.json() as { error?: unknown }).error).toBe("string");
		expect((await mkdirReq(dir, "keep.txt")).status).toBe(409);
		expect(await Bun.file(join(dir, "keep.txt")).text()).toBe("original");

		// Invalid names: empty, traversal, separators, NUL.
		for (const bad of ["", "  ", ".", "..", "a/b", "a\0b"]) {
			const res = await mkdirReq(dir, bad);
			expect(res.status).toBe(400);
			expect(typeof (await res.json() as { error?: unknown }).error).toBe("string");
		}
		expect((await mkdirReq(dir, ["not-a-string"])).status).toBe(400);
		expect((await mkdirReq(dir, 42)).status).toBe(400);

		// Missing parent, nested missing parent (non-recursive), and a file parent.
		expect((await mkdirReq(join(dir, "missing"), "child")).status).toBe(404);
		expect((await mkdirReq(dir, "outer")).status).toBe(201);
		expect((await mkdirReq(join(dir, "outer"), "inner")).status).toBe(201);
		expect(existsSync(join(dir, "outer", "inner"))).toBe(true);
		symlinkSync(join(dir, "outer", "inner"), join(dir, "link"));
		const linked = await mkdirReq(`${dir}/link/..`, "sibling");
		expect(await linked.json()).toEqual({ path: join(dir, "outer", "sibling") });
		expect(existsSync(join(dir, "outer", "sibling"))).toBe(true);
		expect((await mkdirReq(dir, "deep/child")).status).toBe(400);
		expect((await mkdirReq(join(dir, "keep.txt"), "child")).status).toBe(400);
		expect((await mkdirReq("relative/path", "child")).status).toBe(400);
		expect((await mkdirReq(undefined, "child")).status).toBe(400);
		expect((await mkdirReq(dir, undefined)).status).toBe(400);
	});

	test("files are classified for preview; unsupported, damaged and missing documents are refused", async () => {
		const s = await makeStack();
		const dir = tempDir("omp-ws-docs-");
		const kindOf = async (name: string, bytes: string | Uint8Array) => {
			await Bun.write(join(dir, name), bytes);
			const body: unknown = await (await fetch(`${s.base}/api/fs/read?path=${encodeURIComponent(join(dir, name))}`)).json();
			return isRecord(body) ? body.kind : undefined;
		};
		const preview = (name: string) => fetch(`${s.base}/api/fs/preview?path=${encodeURIComponent(join(dir, name))}`);

		expect(await kindOf("paper.PDF", "%PDF-1.4\n")).toBe("pdf");
		expect(await kindOf("slides.pptx", "not a zip at all")).toBe("document");
		expect(await kindOf("notes.txt", "plain")).toBe("text");

		const forPdf = await preview("paper.PDF");
		expect(forPdf.status).toBe(415);
		const damaged = await preview("slides.pptx");
		expect(damaged.status).toBe(422);
		expect(await damaged.json()).toEqual({ error: "slides.pptx is damaged or is not really a .pptx file." });
		expect((await preview("missing.docx")).status).toBe(404);
	});

	test.skipIf(!Bun.which("soffice"))("concurrent requests stream a real converted PDF with private headers", async () => {
		const s = await makeStack();
		const path = join(tempDir("omp-ws-preview-"), "report.rtf");
		await Bun.write(path, "{\\rtf1\\ansi Preview integration test}");
		const url = `${s.base}/api/fs/preview?path=${encodeURIComponent(path)}`;
		const [a, b] = await Promise.all([fetch(url), fetch(url)]);
		expect(a.status).toBe(200);
		expect(a.headers.get("Content-Type")).toBe("application/pdf");
		expect(a.headers.get("Cache-Control")).toContain("no-store");
		const [first, second] = await Promise.all([a.bytes(), b.bytes()]);
		expect(new TextDecoder().decode(first.subarray(0, 5))).toBe("%PDF-");
		expect(new TextDecoder().decode(first.subarray(-32))).toContain("%%EOF");
		expect(second).toEqual(first);
	});

	test("password mode: login flow, cookies, rate limit, WS auth", async () => {
		const s = await makeStack("hunter2secret");
		const me: unknown = await (await fetch(`${s.base}/api/me`)).json();
		expect(me).toEqual({ authenticated: false, passwordRequired: true });
		expect((await fetch(`${s.base}/api/sessions`)).status).toBe(401);
		expect((await fetch(`${s.base}/api/omp-sessions`)).status).toBe(401);

		const wrong = await fetch(`${s.base}/api/login`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ password: "nope" }),
		});
		expect(wrong.status).toBe(401);

		const good = await fetch(`${s.base}/api/login`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ password: "hunter2secret" }),
		});
		expect(good.status).toBe(200);
		const setCookie = good.headers.get("set-cookie") ?? "";
		expect(setCookie).toContain("omp_ws_auth=");
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("SameSite=Strict");
		const cookie = setCookie.split(";")[0]!;

		const authed = await fetch(`${s.base}/api/sessions`, { headers: { cookie } });
		expect(authed.status).toBe(200);

		// WS without the cookie is refused; with it, hello arrives.
		const unauth = openWs(`ws://127.0.0.1:${s.port}/ws`);
		await unauth.closedOrFailed;
		expect(unauth.frames).toHaveLength(0);
		const authedWs = openWs(`ws://127.0.0.1:${s.port}/ws`, { cookie });
		await authedWs.waitForFrame(f => f.t === "hello");
		authedWs.ws.close();

		// 5 failures since the last success hit the per-IP rate limit; the next attempt gets 429.
		for (let i = 0; i < 5; i++) {
			await fetch(`${s.base}/api/login`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ password: `bad${i}` }),
			});
		}
		const limited = await fetch(`${s.base}/api/login`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ password: "hunter2secret" }),
		});
		expect(limited.status).toBe(429);

		// Logout clears the cookie token.
		const logout = await fetch(`${s.base}/api/logout`, { method: "POST", headers: { cookie, "Content-Type": "application/json" } });
		expect(logout.status).toBe(200);
		expect((await fetch(`${s.base}/api/sessions`, { headers: { cookie } })).status).toBe(401);
	});

	test("WS subscription survives startup failure and receives reset/snapshot once on external restart", async () => {
		const stateDir = tempDir("omp-ws-http-restart-");
		const wrapper = join(stateDir, "toggle-omp.sh");
		const flag = join(stateDir, "fail-once");
		writeFileSync(flag, "1");
		writeFileSync(wrapper, `#!/bin/sh\nif [ -f "${flag}" ]; then rm -f "${flag}"; echo "boot boom" >&2; exit 2; fi\nexec "${process.execPath}" "${FAKE_OMP}" "$@"\n`);
		chmodSync(wrapper, 0o755);
		const hub = await Hub.load({ stateDir, ompPath: wrapper, sessionStoreRoot: join(stateDir, "sessions"), log: () => {} });
		const auth = new Auth({ listenHost: "127.0.0.1" });
		const http = startHttpServer({ hub, auth, hostname: "127.0.0.1", port: 0, version: "test", distDir: join(stateDir, "no-dist"), log: () => {} });
		cleanups.push(async () => {
			await http.stop();
			await hub.stop();
		});

		const created = await hub.create({ cwd: stateDir });
		const ws = openWs(`ws://127.0.0.1:${http.port}/ws`, { origin: `http://127.0.0.1:${http.port}` });
		await ws.opened;
		await ws.waitForFrame(f => f.t === "hello");
		const flushWs = async () => {
			const start = ws.frames.length;
			ws.ws.send(JSON.stringify({ t: "ping" }));
			await ws.waitForFrame(f => ws.frames.indexOf(f, start) >= start && f.t === "pong");
		};
		ws.ws.send(JSON.stringify({ t: "subscribe", sessionId: created.id }));

		await ws.waitForFrame(f => f.t === "event" && f.event.kind === "notice" && f.event.level === "error");
		await flushWs();
		const errNotices = ws.frames.filter(f => f.t === "event" && f.event.kind === "notice" && f.event.level === "error");
		expect(errNotices).toHaveLength(1);

		const beforeCount = ws.frames.length;
		// Simulate an external restart (e.g. from Feishu or another browser tab).
		const restartPromise = created.command({ type: "restart" }, { kind: "feishu", chatId: "oc_1" });
		await ws.waitForFrame(f => ws.frames.indexOf(f, beforeCount) >= beforeCount && f.t === "event" && f.event.kind === "reset");
		ws.ws.send(JSON.stringify({ t: "subscribe", sessionId: created.id }));
		await restartPromise;

		await ws.waitForFrame(f => ws.frames.indexOf(f, beforeCount) >= beforeCount && f.t === "event" && f.event.kind === "notice" && f.event.message === "Session restarted.");
		await flushWs();
		const afterFrames = ws.frames.slice(beforeCount);
		const idleSnaps = afterFrames.filter(f => f.t === "snapshot" && f.snapshot.summary.status === "idle");
		expect(idleSnaps).toHaveLength(1);
		ws.ws.close();
	});

	test("refreshing an errored subscription does not auto-respawn, and ordinary external recovery syncs history", async () => {
		const stateDir = tempDir("omp-ws-http-err-");
		const wrapper = join(stateDir, "toggle-omp.sh");
		const flag = join(stateDir, "fail-once");
		const spawnLog = join(stateDir, "spawns.log");
		writeFileSync(flag, "1");
		writeFileSync(wrapper, `#!/bin/sh\necho "$$" >> "${spawnLog}"\nif [ -f "${flag}" ]; then rm -f "${flag}"; echo "boot boom" >&2; exit 2; fi\nexec "${process.execPath}" "${FAKE_OMP}" "$@"\n`);
		chmodSync(wrapper, 0o755);
		const hub = await Hub.load({ stateDir, ompPath: wrapper, sessionStoreRoot: join(stateDir, "sessions"), log: () => {} });
		const auth = new Auth({ listenHost: "127.0.0.1" });
		const http = startHttpServer({ hub, auth, hostname: "127.0.0.1", port: 0, version: "test", distDir: join(stateDir, "no-dist"), log: () => {} });
		cleanups.push(async () => {
			await http.stop();
			await hub.stop();
		});

		const created = await hub.create({ cwd: stateDir });
		const ws = openWs(`ws://127.0.0.1:${http.port}/ws`, { origin: `http://127.0.0.1:${http.port}` });
		await ws.opened;
		await ws.waitForFrame(f => f.t === "hello");
		const flushWs = async () => {
			const start = ws.frames.length;
			ws.ws.send(JSON.stringify({ t: "ping" }));
			await ws.waitForFrame(f => ws.frames.indexOf(f, start) >= start && f.t === "pong");
		};
		ws.ws.send(JSON.stringify({ t: "subscribe", sessionId: created.id }));
		await ws.waitForFrame(f => f.t === "event" && f.event.kind === "notice" && f.event.level === "error");
		await flushWs();

		// Re-subscribing while already subscribed to an errored session must not auto-respawn.
		const beforeRefresh = ws.frames.length;
		ws.ws.send(JSON.stringify({ t: "subscribe", sessionId: created.id }));
		await ws.waitForFrame(f => ws.frames.indexOf(f, beforeRefresh) >= beforeRefresh && f.t === "snapshot" && f.snapshot.summary.status === "error");
		expect((await Bun.file(spawnLog).text()).trim().split("\n")).toHaveLength(1);

		// An ordinary external snapshot() recovery notifies the still-subscribed tab via history.
		const beforeRecover = ws.frames.length;
		await created.snapshot();
		await ws.waitForFrame(f => ws.frames.indexOf(f, beforeRecover) >= beforeRecover && f.t === "event" && f.event.kind === "history");
		ws.ws.send(JSON.stringify({ t: "subscribe", sessionId: created.id }));
		await ws.waitForFrame(f => ws.frames.indexOf(f, beforeRecover) >= beforeRecover && f.t === "snapshot" && f.snapshot.summary.status === "idle");
		ws.ws.close();
	});

	test("GET /api/fs/dirs lists downstream subfolders, filters prefixes, hides dotfiles by default, and resolves directory symlinks", async () => {
		const s = await makeStack();
		const root = tempDir("omp-ws-dirs-");
		mkdirSync(join(root, "alpha"));
		mkdirSync(join(root, "alpine"));
		mkdirSync(join(root, "beta"));
		mkdirSync(join(root, ".secret"));
		writeFileSync(join(root, "readme.md"), "not a dir");
		symlinkSync(join(root, "beta"), join(root, "beta-link"));

		// Existing dir -> lists all visible child dirs (including dir symlinks), excludes files & hidden dirs.
		const res1 = await fetch(`${s.base}/api/fs/dirs?path=${encodeURIComponent(root)}`);
		expect(res1.status).toBe(200);
		const data1 = await res1.json() as { base: string; isDir: boolean; dirs: { name: string; path: string }[]; parent?: string };
		expect(data1.isDir).toBe(true);
		expect(data1.base).toBe(root);
		expect(data1.parent).toBeTruthy();
		expect(data1.dirs.map(d => d.name)).toEqual(["alpha", "alpine", "beta", "beta-link"]);

		// Partial prefix -> filters siblings in parent.
		const res2 = await fetch(`${s.base}/api/fs/dirs?path=${encodeURIComponent(join(root, "alp"))}`);
		expect(res2.status).toBe(200);
		const data2 = await res2.json() as { isDir: boolean; dirs: { name: string }[] };
		expect(data2.isDir).toBe(false);
		expect(data2.dirs.map(d => d.name)).toEqual(["alpha", "alpine"]);

		// Dot prefix -> includes hidden dirs; repeated slashes normalize cleanly; >64 dir symlinks all resolved.
		const res3 = await fetch(`${s.base}/api/fs/dirs?path=${encodeURIComponent(`${root}/.`)}`);
		expect(res3.status).toBe(200);
		const data3 = await res3.json() as { isDir: boolean; dirs: { name: string }[] };
		expect(data3.isDir).toBe(false);
		expect(data3.dirs.map(d => d.name)).toContain(".secret");

		const resSlash = await fetch(`${s.base}/api/fs/dirs?path=${encodeURIComponent("///")}`);
		expect(resSlash.status).toBe(200);
		const dataSlash = await resSlash.json() as { base: string; parent?: string };
		expect(dataSlash.base).toBe("/");
		expect(dataSlash.parent).toBeUndefined();

		const manyDir = tempDir("omp-ws-symlinks-");
		const targetDir = join(manyDir, "_target");
		mkdirSync(targetDir);
		for (let i = 0; i < 66; i++) symlinkSync(targetDir, join(manyDir, `link-${String(i).padStart(2, "0")}`));
		const resMany = await fetch(`${s.base}/api/fs/dirs?path=${encodeURIComponent(manyDir)}&limit=100`);
		expect(resMany.status).toBe(200);
		const dataMany = await resMany.json() as { dirs: { name: string }[] };
		expect(dataMany.dirs.length).toBe(67);

		// Non-existent parent -> 404.
		const res4 = await fetch(`${s.base}/api/fs/dirs?path=${encodeURIComponent(join(root, "missing", "child"))}`);
		expect(res4.status).toBe(404);
	});

	test("subscribing to a suspended session returns a suspended snapshot without spawning omp, and wake starts it", async () => {
		const s = await makeStack();
		const cwd = tempDir("omp-ws-susp-ws-");
		const created = await s.hub.create({ cwd, name: "Parked" });
		await created.command({ type: "suspend" });
		expect(created.summary().status).toBe("suspended");

		const ws = openWs(`ws://127.0.0.1:${s.port}/ws`, { origin: `http://127.0.0.1:${s.port}` });
		await ws.opened;
		await ws.waitForFrame(f => f.t === "hello");
		await ws.waitForFrame(f => f.t === "sessions");

		ws.ws.send(JSON.stringify({ t: "subscribe", sessionId: created.id }));
		const snap = await ws.waitForFrame(f => f.t === "snapshot");
		if (snap.t !== "snapshot") throw new Error("unreachable");
		expect(snap.snapshot.summary.status).toBe("suspended");
		// Confirm no background spawn happens after subscribe.
		await Bun.sleep(100);
		expect(created.summary().status).toBe("suspended");

		// Explicit wake starts the session and emits reset for the subscribed tab.
		const beforeWake = ws.frames.length;
		ws.ws.send(JSON.stringify({ t: "cmd", reqId: "w1", sessionId: created.id, cmd: { type: "wake" } }));
		const res = await ws.waitForFrame(f => f.t === "cmd_result" && f.reqId === "w1");
		expect(res).toMatchObject({ t: "cmd_result", reqId: "w1", ok: true });
		await ws.waitForFrame(f => ws.frames.indexOf(f, beforeWake) >= beforeWake && f.t === "event" && f.event.kind === "reset");
		expect(created.summary().status).toBe("idle");
		ws.ws.close();
	});

	test("GET /api/fs/search fuzzy-matches workspace files, skips node_modules/.git, and supports dot queries", async () => {
		const s = await makeStack();
		const root = tempDir("omp-ws-search-");
		mkdirSync(join(root, "src", "server"), { recursive: true });
		mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
		mkdirSync(join(root, ".git"), { recursive: true });
		writeFileSync(join(root, "src", "server", "http.ts"), "export {};\n");
		writeFileSync(join(root, "src", "server", "hub.ts"), "export {};\n");
		writeFileSync(join(root, "node_modules", "pkg", "index.js"), "");
		writeFileSync(join(root, ".git", "HEAD"), "");
		writeFileSync(join(root, ".env.local"), "A=1\n");

		const r1 = await fetch(`${s.base}/api/fs/search?cwd=${encodeURIComponent(root)}&q=http`);
		expect(r1.status).toBe(200);
		const d1 = await r1.json() as { entries: { path: string; kind: string }[] };
		expect(d1.entries.map(e => e.path)).toEqual(["src/server/http.ts"]);

		// Skips node_modules and .git, and hides dotfiles unless queried with a leading dot.
		const r2 = await fetch(`${s.base}/api/fs/search?cwd=${encodeURIComponent(root)}&q=`);
		const d2 = await r2.json() as { entries: { path: string }[] };
		expect(d2.entries.map(e => e.path)).toContain("src/server/hub.ts");
		expect(d2.entries.some(e => e.path.includes("node_modules") || e.path.includes(".git") || e.path.includes(".env"))).toBe(false);

		const r3 = await fetch(`${s.base}/api/fs/search?cwd=${encodeURIComponent(root)}&q=.env`);
		const d3 = await r3.json() as { entries: { path: string }[] };
		expect(d3.entries.map(e => e.path)).toEqual([".env.local"]);
	});

	test("POST /api/sessions/:id/uploads stores sanitized files, enforces Content-Type, and cleans up on session delete", async () => {
		const s = await makeStack();
		const cwd = tempDir("omp-ws-upload-cwd-");
		const created = await s.hub.create({ cwd, name: "Uploader" });

		// Wrong Content-Type -> 415.
		const badType = await fetch(`${s.base}/api/sessions/${created.id}/uploads`, {
			method: "POST",
			headers: { "Content-Type": "text/plain" },
			body: "hello",
		});
		expect(badType.status).toBe(415);

		// Unknown session -> 404.
		const missing = await fetch(`${s.base}/api/sessions/does-not-exist/uploads`, {
			method: "POST",
			headers: { "Content-Type": "application/octet-stream", "X-Upload-Filename": "a.txt" },
			body: "hello",
		});
		expect(missing.status).toBe(404);

		// Valid upload with traversal attempt + Unicode filename -> sanitized and written inside session uploads dir.
		const payload = new TextEncoder().encode("report line 1\nreport line 2\n");
		const ok = await fetch(`${s.base}/api/sessions/${created.id}/uploads`, {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Upload-Filename": encodeURIComponent("../../实验 报告.txt"),
				"X-Upload-Mime": "text/plain",
			},
			body: payload,
		});
		expect(ok.status).toBe(201);
		const info = await ok.json() as { name: string; path: string; size: number; mimeType?: string };
		expect(info.name).toBe("实验 报告.txt");
		expect(info.size).toBe(payload.byteLength);
		expect(info.mimeType).toBe("text/plain");
		expect(info.path.startsWith(join(s.hub.stateDir, "uploads", created.id))).toBe(true);
		expect(await Bun.file(info.path).text()).toBe("report line 1\nreport line 2\n");

		// Closing the session removes its uploaded files.
		const del = await fetch(`${s.base}/api/sessions/${created.id}`, {
			method: "DELETE",
			headers: { "Content-Type": "application/json" },
		});
		expect(del.status).toBe(200);
		expect(await Bun.file(info.path).exists()).toBe(false);
	});

	test("POST /api/sessions with ephemeral:true requires no cwd and cleans up scratch on DELETE", async () => {
		const s = await makeStack();
		const res = await fetch(`${s.base}/api/sessions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ephemeral: true }),
		});
		expect(res.status).toBe(201);
		const created = await res.json() as { id: string; cwd: string; ephemeral?: boolean; title: string };
		expect(created.ephemeral).toBe(true);
		expect(created.title).toBe("Temp chat");
		expect(created.cwd).toBe(join(s.hub.stateDir, "scratch", created.id));

		const scratchFile = join(created.cwd, "tmp.txt");
		await Bun.write(scratchFile, "scratch");
		expect(await Bun.file(scratchFile).exists()).toBe(true);

		const del = await fetch(`${s.base}/api/sessions/${created.id}`, {
			method: "DELETE",
			headers: { "Content-Type": "application/json" },
		});
		expect(del.status).toBe(200);
		expect(await Bun.file(scratchFile).exists()).toBe(false);
	});

	test("snapshot route serves a session's transcript without spawning omp and trims to the requested tail", async () => {
		const spawnLog = join(tempDir("omp-ws-snapshot-"), "spawns.log");
		const s = await makeStack(undefined, undefined, { FAKE_SPAWN_LOG: spawnLog, FAKE_DELAY_MS: "0" });
		const cwd = tempDir("omp-ws-snapshot-cwd-");
		const create = await fetch(`${s.base}/api/sessions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ cwd, name: "Snapshot" }),
		});
		const created: unknown = await create.json();
		if (!isRecord(created) || typeof created.id !== "string") throw new Error("bad summary");
		const url = `${s.base}/api/sessions/${encodeURIComponent(created.id)}/snapshot`;

		// A dormant session answers from memory: no omp process may start just to be looked at.
		const dormant = await fetch(url);
		expect(dormant.status).toBe(200);
		const empty: unknown = await dormant.json();
		if (!isRecord(empty)) throw new Error("bad snapshot");
		expect(empty.messages).toEqual([]);
		expect(empty.hasMore).toBe(false);
		expect(isRecord(empty.summary) && empty.summary.status).toBe("dormant");
		expect(await Bun.file(spawnLog).exists()).toBe(false);

		const handle = s.hub.get(created.id);
		if (!handle) throw new Error("missing handle");
		await handle.command({ type: "prompt", text: "SAY snapshot body" });
		const deadline = Date.now() + 5000;
		while ((handle.currentSnapshot().messages.length < 2 || handle.summary().status !== "idle") && Date.now() < deadline) await Bun.sleep(20);
		expect(handle.summary().status).toBe("idle");

		const full: unknown = await (await fetch(url)).json();
		if (!isRecord(full) || !Array.isArray(full.messages)) throw new Error("bad snapshot");
		expect(full.messages).toHaveLength(2);
		expect(full.hasMore).toBe(false);

		// `messages=N` keeps the last N rows and reports that older ones exist.
		const one: unknown = await (await fetch(`${url}?messages=1`)).json();
		if (!isRecord(one) || !Array.isArray(one.messages)) throw new Error("bad snapshot");
		expect(one.messages).toHaveLength(1);
		expect(one.hasMore).toBe(true);
		expect(one.messages[0]).toMatchObject({ index: 1, message: { role: "assistant", content: [{ type: "text", text: "snapshot body" }] } });

		const zero: unknown = await (await fetch(`${url}?messages=0`)).json();
		if (!isRecord(zero) || !Array.isArray(zero.messages)) throw new Error("bad snapshot");
		expect(zero.messages).toEqual([]);
		expect(zero.hasMore).toBe(true);

		const unknownSession = await fetch(`${s.base}/api/sessions/nope/snapshot`);
		expect(unknownSession.status).toBe(404);
		expect(await unknownSession.json()).toMatchObject({ code: "not_found" });
	});
});
