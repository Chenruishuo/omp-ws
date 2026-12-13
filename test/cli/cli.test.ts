import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeStack, spawnCount, tempDir, waitFor, waitForSocket, writeServerEnv, type Stack } from "./harness.ts";

const stacks: Stack[] = [];

afterEach(async () => {
	for (const stack of stacks.splice(0)) await stack.stop();
});

async function stack(options?: { password?: string }): Promise<Stack> {
	const created = await makeStack(options);
	stacks.push(created);
	return created;
}

describe("auth", () => {
	test("reads the password from <state-dir>/secrets/server.env and never prints it or the token", async () => {
		const password = "hunter2-secret";
		const s = await stack({ password });
		await s.create(undefined, `Alpha ${password}`);
		let token = "";
		const issue = s.auth.cookieHeader.bind(s.auth);
		s.auth.cookieHeader = (value, secure) => { token = value; return issue(value, secure); };
		const list = s.hub.list.bind(s.hub);
		s.hub.list = () => list().map(summary => ({ ...summary, title: `${summary.title} ${token}` }));
		const stateDir = tempDir("omp-ws-cli-env-");
		writeServerEnv(stateDir, { OMP_WS_PASSWORD: `"${password}"` });
		const ok = await s.run(["list"], { stateDir });
		expect(ok.code).toBe(0);
		expect(ok.stdout).toContain("Alpha");
		expect(ok.stdout).not.toContain(password);
		expect(ok.stderr).not.toContain(password);
		expect(ok.stdout).not.toMatch(/omp_ws_auth=/);
		const listed = await s.run(["list", "--json"], { stateDir });
		expect(JSON.parse(listed.stdout)[0].title === "Alpha *** ***").toBe(true);
		expect(token.length > 0).toBe(true);
		const me = await fetch(`${s.base}/api/me`, { proxy: false, headers: { Cookie: `omp_ws_auth=${token}` } });
		expect((await me.json()).authenticated).toBe(false);
	});

	test("SIGTERM revokes the actual watch cookie", async () => {
		const s = await stack({ password: "signal-test-password" });
		let cookie = "";
		const issue = s.auth.cookieHeader.bind(s.auth);
		s.auth.cookieHeader = (token, secure) => { cookie = `omp_ws_auth=${token}`; return issue(token, secure); };
		const child = Bun.spawn([process.execPath, new URL("../../src/cli/ctl.ts", import.meta.url).pathname, "--url", s.base, "--state-dir", s.stateDir, "watch"], { env: { ...process.env, OMP_WS_PASSWORD: undefined }, stdout: "ignore", stderr: "ignore" });
		try {
			await waitForSocket(s);
			const me = async () => (await (await fetch(`${s.base}/api/me`, { proxy: false, headers: { Cookie: cookie } })).json()).authenticated;
			expect(await me()).toBe(true);
			child.kill("SIGTERM");
			expect(await child.exited).toBe(0);
			expect(await me()).toBe(false);
		} finally { if (child.exitCode === null) child.kill("SIGKILL"); }
	});

	test("a failed login is exit 1 and leaks neither the password nor a token", async () => {
		const password = "correct-horse";
		const s = await stack({ password });
		const stateDir = tempDir("omp-ws-cli-bad-");
		writeServerEnv(stateDir, { OMP_WS_PASSWORD: "wrong-horse-battery" });
		const bad = await s.run(["list"], { stateDir });
		expect(bad.code).toBe(1);
		expect(bad.stderr).toContain("login failed");
		expect(bad.stderr).not.toContain("wrong-horse-battery");
		expect(bad.stderr).not.toContain(password);
		expect(bad.stderr).not.toMatch(/omp_ws_auth=/);
	});

	test("the password environment variable wins and unauthenticated reads are refused", async () => {
		const s = await stack({ password: "env-pass" });
		await s.create(undefined, "Alpha");
		const viaEnv = await s.run(["list"], { env: { OMP_WS_PASSWORD: "env-pass" } });
		expect(viaEnv.code).toBe(0);
		// No password anywhere: a clear message, no partial output.
		const none = await s.run(["list"], { stateDir: tempDir("omp-ws-cli-nopw-") });
		expect(none.code).toBe(1);
		expect(none.stderr).toContain("a password is required");
		expect(none.stdout).toBe("");
	});
});

describe("read commands", () => {
	test("list and status on a dormant session never spawn omp", async () => {
		const s = await stack();
		const created = await s.create(undefined, "Dormant One");
		const list = await s.run(["list"]);
		expect(list.code).toBe(0);
		expect(list.stdout).toContain("Dormant One");
		expect(list.stdout).toContain(created.id.slice(0, 8));
		expect(list.stdout).toContain("dormant");

		const status = await s.run(["status", "Dormant"]);
		expect(status.code).toBe(0);
		expect(status.stdout).toContain("status dormant");
		expect(status.stdout).toContain(created.cwd);

		const json = await s.run(["status", "Dormant", "--json"]);
		expect(json.code).toBe(0);
		const report = JSON.parse(json.stdout) as {
			session: { id: string; status: string; title: string };
			runningTools: unknown[];
			pendingUi: unknown[];
			offline: boolean;
		};
		expect(report.session.id).toBe(created.id);
		expect(report.session.status).toBe("dormant");
		expect(report.session.title).toBe("Dormant One");
		expect(report.runningTools).toEqual([]);
		expect(report.pendingUi).toEqual([]);
		expect(report.offline).toBe(true);
		expect(await spawnCount(s)).toBe(0);

		const listJson = await s.run(["list", "--json"]);
		const summaries = JSON.parse(listJson.stdout) as { id: string }[];
		expect(summaries.map(summary => summary.id)).toEqual([created.id]);
		expect(await spawnCount(s)).toBe(0);
	});

	test("tail reads a dormant session offline from its native session file", async () => {
		const s = await stack();
		const created = await s.create(undefined, "Offline");
		const root = tempDir("omp-ws-native-");
		const bucket = join(root, "-tmp-project");
		mkdirSync(bucket, { recursive: true });
		const lines = [
			{ type: "session", id: created.ompSessionId, cwd: created.cwd, timestamp: "2026-01-01T00:00:00.000Z" },
			{ type: "model_change", id: "e1", parentId: null, model: "fake/model" },
			{ type: "message", id: "e2", parentId: "e1", message: { role: "user", content: [{ type: "text", text: "first question" }] } },
			{ type: "custom", id: "e3", parentId: "e2", customType: "tool_execution_start", data: {} },
			{
				type: "message",
				id: "e4",
				parentId: "e3",
				message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls -la" } }], stopReason: "toolUse" },
			},
			{ type: "message", id: "e5", parentId: "e4", message: { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "a\nb\nc\nd\ne" }] } },
			{ type: "message", id: "sibling", parentId: "e3", message: { role: "assistant", content: "abandoned branch" } },
			{ type: "message", id: "e6", parentId: "e5", message: { role: "assistant", content: [{ type: "text", text: "the final answer" }], stopReason: "stop" } },
			{ type: "custom", id: "e7", parentId: "e6", customType: "checkpoint" },
		];
		writeFileSync(join(bucket, `2026-01-01T00-00-00-000Z_${created.ompSessionId}.jsonl`), `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);

		const tail = await s.run(["tail", "Offline", "-n", "3", "--omp-sessions-dir", root]);
		expect(tail.code).toBe(0);
		expect(tail.stdout).toContain("offline: from session file, process not running");
		expect(tail.stdout).toContain("the final answer");
		expect(tail.stdout).toContain("bash:");
		// Two lines of tool output by default, with a cut note for the rest.
		expect(tail.stdout).toContain("lines cut");
		expect(tail.stdout).not.toContain("first question");
		expect(tail.stdout).not.toContain("abandoned branch");

		const full = await s.run(["tail", "Offline", "-n", "10", "--full", "--omp-sessions-dir", root]);
		expect(full.stdout).toContain("first question");
		expect(full.stdout).toContain("\n    c\n    d\n    e\n");
		expect(await spawnCount(s)).toBe(0);

		// No file: an empty tail, still without spawning.
		const missing = await s.run(["tail", "Offline", "--omp-sessions-dir", tempDir("omp-ws-empty-")]);
		expect(missing.code).toBe(0);
		expect(missing.stdout).toContain("no transcript rows");
		expect(await spawnCount(s)).toBe(0);
	});

	test("the old server without the snapshot route is diagnosed, not guessed", async () => {
		const s = await stack();
		const created = await s.create(undefined, "Old Server");
		// A route-less server answers 404 with a body that carries no `code`.
		const real = s.base;
		const proxy = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				const url = new URL(req.url);
				if (url.pathname.endsWith("/snapshot")) return new Response("Not found", { status: 404 });
				return await fetch(`${real}${url.pathname}${url.search}`, { headers: req.headers, proxy: false });
			},
		});
		const result = await s.run(["status", "Old Server"], {});
		expect(result.code).toBe(0); // the real route still answers
		const viaProxy = await mainAt(`http://127.0.0.1:${proxy.port}`, ["status", created.id.slice(0, 8)]);
		expect(viaProxy.code).toBe(1);
		expect(viaProxy.stderr).toContain("server lacks /api/sessions/:id/snapshot — restart omp-ws");
		proxy.stop(true);
	});
});

async function mainAt(url: string, argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	const { main } = await import("../../src/cli/ctl.ts");
	let stdout = "", stderr = "";
	const dir = tempDir("omp-ws-cli-proxy-");
	const code = await main([...argv, "--url", url, "--state-dir", dir], {
		stdout: text => { stdout += text; },
		stderr: text => { stderr += text; },
		env: { HOME: process.env.HOME },
	});
	return { code, stdout, stderr };
}

describe("write commands", () => {
	test("send --wait returns the fake reply and defaults to followUp while running", async () => {
		const s = await stack();
		const created = await s.create(undefined, "Talker");
		const reply = await s.run(["send", "Talker", "SAY hello from fake", "--wait", "--timeout", "30"]);
		expect(reply.code).toBe(0);
		expect(reply.stdout.trim()).toBe("hello from fake");
		expect(created.id.length).toBe(36);

		const first = s.run(["send", "Talker", "HOLD_FOR_NEXT_PROMPT", "--wait", "--timeout", "3"]);
		await waitFor(() => s.hub.get(created.id)!.summary().status === "running");
		const queued = await s.run(["send", "Talker", "SAY follow-up reply", "--wait", "--timeout", "3"]);
		expect(queued.code).toBe(0);
		expect(queued.stdout.trim()).toBe("follow-up reply");
		expect((await first).stdout.trim()).toBe("first turn; second admitted as followUp");
	});

	test("the CLI process exits after the reply, not after the turn/connection deadline; loopback bypasses proxy variables", async () => {
		const s = await stack({ password: "process-test-password" });
		const target = await s.create(undefined, "Child");
		const proxy = "http://127.0.0.1:9";
		const child = Bun.spawn([process.execPath, new URL("../../src/cli/ctl.ts", import.meta.url).pathname, "--url", s.base, "--state-dir", s.stateDir, "send", target.id, "/queue SAY rewritten", "--wait", "--timeout", "100"], {
			cwd: s.stateDir, stdout: "pipe", stderr: "pipe", env: { ...process.env, OMP_WS_PASSWORD: undefined, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, NO_PROXY: "", no_proxy: "" },
		});
		// A fake clock in the parent cannot reveal a referenced timer in the CLI process.
		const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
		try {
			expect(await child.exited).toBe(0);
			expect((await new Response(child.stdout).text()).trim()).toBe("rewritten");
		} finally { clearTimeout(timer); }
	});

	test("send --wait sees a pre-admission dialog; wait-through returns the actual reply", async () => {
		const s = await stack();
		const target = await s.create(undefined, "Gated");
		const gate = await s.run(["send", target.id, "GATE_INPUT", "--json", "--wait", "--timeout", "1"]);
		expect(gate.code).toBe(4);
		expect(JSON.parse(gate.stdout).pendingUi[0].id).toBe("admission");
		expect((await s.run(["answer", target.id, "--yes"])).code).toBe(0);
		await waitFor(() => s.hub.get(target.id)!.currentSnapshot().messages.some(r => r.message.role === "assistant"));
		const wait = s.run(["send", target.id, "UI confirm", "--wait-through-dialogs", "--wait", "--timeout", "2"]);
		await waitFor(() => s.hub.get(target.id)!.summary().pendingUi === 1);
		await s.run(["answer", target.id, "--no"]);
		expect((await wait).stdout.trim()).toBe("ui answered: false");
		const timeout = await s.run(["send", target.id, "NEVER", "--wait", "--timeout", "0.15"]);
		expect(timeout.code).toBe(3);
	});

	test("send refuses self without --allow-self", async () => {
		const s = await stack();
		const created = await s.create(undefined, "Self Talk");
		const refused = await s.run(["send", "self", "SAY loop"], { env: { OMP_WS_SESSION_ID: created.id } });
		expect(refused.code).toBe(2);
		expect(refused.stderr).toContain("--allow-self");
		expect(await spawnCount(s)).toBe(0);
	});

	test("ui lists a pending confirm and answer --yes resolves it", async () => {
		const s = await stack();
		await s.create(undefined, "Dialog");
		await s.run(["send", "Dialog", "UI confirm"]);
		await waitFor(async () => (await s.hub.list())[0]!.pendingUi === 1);

		const ui = await s.run(["ui", "Dialog"]);
		expect(ui.code).toBe(0);
		expect(ui.stdout).toContain("[confirm]");
		expect(ui.stdout).toContain("Continue?");
		expect(ui.stdout).toContain("--yes");

		const json = JSON.parse((await s.run(["ui", "Dialog", "--json"])).stdout) as { pendingUi: { id: string; method: string }[] };
		expect(json.pendingUi[0]!.method).toBe("confirm");

		const answered = await s.run(["answer", "Dialog", "--yes"]);
		expect(answered.code).toBe(0);
		expect(answered.stdout).toContain("answered");
		expect((await s.run(["ui", "Dialog"])).stdout).toContain("no pending dialogs");

		// An answer flag that does not apply is a usage error, listed against the dialog.
		await s.run(["send", "Dialog", "UI confirm"]);
		await waitFor(async () => (await s.hub.list())[0]!.pendingUi === 1);
		const wrong = await s.run(["answer", "Dialog", "--field", "a=b", "--id", "ui_2"]);
		expect(wrong.code).toBe(2);
		expect(wrong.stderr).toContain("does not apply");
		// Answer the dialog so the test does not leave the session blocked.
		expect((await s.run(["answer", "Dialog", "--no", "--id", "ui_2"])).code).toBe(0);
	});

	test("answer --field submits a form", async () => {
		const s = await stack();
		await s.create(undefined, "Form");
		await s.run(["send", "Form", "UI form"]);
		await waitFor(async () => (await s.hub.list())[0]!.pendingUi === 1);
		const ui = await s.run(["ui", "Form"]);
		expect(ui.stdout).toContain("radio go");
		const bad = await s.run(["answer", "Form", "--field", "nope=1"]);
		expect(bad.code).toBe(2);
		expect(bad.stderr).toContain("unknown field");
		const answered = await s.run(["answer", "Form", "--field", "go=yes"]);
		expect(answered.code).toBe(0);
		await waitFor(async () => (await s.hub.list())[0]!.status === "idle");
		const tail = await s.run(["tail", "Form", "-n", "3"]);
		expect(tail.stdout).toContain('"go":"yes"');
	});

	test("repeated checkbox selections click fresh dialog ids without implicitly choosing a closing action", async () => {
		const s = await stack();
		const target = await s.create();
		const run = s.run(["send", target.id, "UI checkbox", "--wait", "--wait-through-dialogs", "--timeout", "3"]);
		await waitFor(() => s.hub.get(target.id)!.summary().pendingUi === 1);
		expect((await s.run(["answer", target.id, "--choose", "alpha", "--choose", "beta"])).code).toBe(0);
		await waitFor(() => s.hub.get(target.id)!.currentSnapshot().pendingUi.some(p => p.method === "select" && p.checkedIndices?.length === 2));
		expect((await s.run(["answer", target.id, "--choose", "Done"])).code).toBe(0);
		expect((await run).stdout.trim()).toBe("checked: alpha, beta");
	});

	test("watch --once catches done after a send, with --exec receiving the event env", async () => {
		const s = await stack();
		const created = await s.create(undefined, `Watched '$HOME'`);
		const log = join(s.stateDir, "exec.log");
		const watch = s.run([
			"watch", "--on", "done", "--once", "--timeout", "30", "--session", "Watched",
			"--exec", `printf '%s|%s|%s\\n' "$OMP_WS_EVENT_KIND" "$OMP_WS_EVENT_SESSION" "$OMP_WS_EVENT_TITLE" >> ${log}; printf '%s' "$OMP_WS_EVENT" >> ${log}.json`,
		]);
		// Wait for the watcher's own socket: the event must happen after it subscribed.
		await waitForSocket(s);
		await s.run(["send", "Watched", "SAY done now"]);
		const result = await watch;
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("done");
		expect(result.stdout).toContain("done now");
		expect(result.stdout).toContain(created.id.slice(0, 8));
		await waitFor(async () => (await Bun.file(log).text().catch(() => "")).includes("done"));
		expect((await Bun.file(log).text()).trim()).toBe(`done|${created.id}|${created.title}`);
		const event = JSON.parse(await Bun.file(`${log}.json`).text()) as { kind: string; sessionId: string; title: string };
		expect(event.kind).toBe("done");
		expect(event.sessionId).toBe(created.id);
		expect((await s.run(["list"])).code).toBe(0);
	});

	test("watch --notify-session delivers a followUp prompt to the target", async () => {
		const s = await stack();
		await s.create(undefined, "Source");
		const target = await s.create(undefined, "Notifier");
		const watch = s.run([
			"watch", "--on", "done", "--session", "Source", "--notify-session", "Notifier",
			"--notify-batch", "150ms", "--timeout", "30", "--once",
		]);
		await waitForSocket(s);
		await s.run(["send", "Source", "SAY notifiable"]);
		const result = await watch;
		expect(result.code).toBe(0);
		await waitFor(async () => {
			const snapshot = await s.hub.get(target.id)?.currentSnapshot();
			return snapshot?.messages.some(row => row.message.role === "user") === true;
		}, 8000);
		const snapshot = (await s.hub.get(target.id)!.currentSnapshot()).messages;
		const prompt = snapshot.find(row => row.message.role === "user");
		const text = JSON.stringify(prompt?.message.content ?? "");
		expect(text).toContain("[omp-ws watch]");
		expect(text).toContain("notifiable");
		expect(text).toContain("automated notice");
	});

	test("watch --once with --timeout exits 3 when nothing happens", async () => {
		const s = await stack();
		await s.create(undefined, "Idle One");
		const result = await s.run(["watch", "--once", "--timeout", "500ms", "--session", "Idle One"]);
		expect(result.code).toBe(3);
		expect(result.stdout).toBe("");
	});
});

describe("management", () => {
	test("sleep, wake, rename and model round-trip", async () => {
		const s = await stack();
		const created = await s.create(undefined, "Managed");
		// `--wait` so the turn has finished: sleep only stops an idle process.
		await s.run(["send", "Managed", "SAY hi", "--wait", "--timeout", "30"]);
		expect(await spawnCount(s)).toBe(1);
		const slept = await s.run(["sleep", "Managed"]);
		expect(slept.code, slept.stderr).toBe(0);
		expect(s.hub.list()[0]!.status).toBe("suspended");
		const woken = await s.run(["wake", "Managed"]);
		expect(woken.code).toBe(0);
		expect(await spawnCount(s)).toBe(2);

		expect((await s.run(["rename", "Managed", "RenamedSession"])).code).toBe(0);
		expect((await s.run(["list"])).stdout).toContain("RenamedSession");

		const models = await s.run(["model", "RenamedSession"]);
		expect(models.code).toBe(0);
		expect(models.stdout).toContain("fake/fake-model-1");
		const switched = await s.run(["model", "RenamedSession", "fake/fake-model-1:high"]);
		expect(switched.code).toBe(0);
		expect(switched.stdout).toContain("thinking high");
		const renamed = await s.run(["status", created.id.slice(0, 8)]);
		expect(renamed.code).toBe(0);
	});

	test("new prints the created id and honours --name/--cwd", async () => {
		const s = await stack();
		const cwd = tempDir("omp-ws-cli-new-");
		const created = await s.run(["new", "--cwd", cwd, "--name", "Fresh"]);
		expect(created.code).toBe(0);
		const id = created.stdout.trim();
		expect(id).toHaveLength(36);
		expect(s.hub.list().some(summary => summary.id === id && summary.title === "Fresh")).toBe(true);
		const ephemeral = await s.run(["new", "--ephemeral", "--json"]);
		expect(ephemeral.code).toBe(0);
		expect((JSON.parse(ephemeral.stdout) as { ephemeral?: boolean }).ephemeral).toBe(true);
	});

	test("hanging up on the server is an error, not a stack trace", async () => {
		const result = await mainAt("http://127.0.0.1:9", ["list"]);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("cannot reach");
		expect(result.stderr).not.toContain("at ");
	});
});
