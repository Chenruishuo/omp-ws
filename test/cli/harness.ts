// In-process omp-ws stack plus a `main()` runner, for the CLI tests.
// The server runs on a random loopback port with fake-omp; the CLI talks to it over HTTP/WS.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth } from "../../src/server/auth.ts";
import { Hub } from "../../src/server/hub.ts";
import { startHttpServer, type HttpServer } from "../../src/server/http.ts";
import { main } from "../../src/cli/ctl.ts";
import type { SessionSummary } from "../../src/shared/protocol.ts";

const FAKE_OMP = new URL("../fixtures/fake-omp.ts", import.meta.url).pathname;

export interface CliResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface Stack {
	base: string;
	hub: Hub;
	auth: Auth;
	http: HttpServer;
	stateDir: string;
	/** fake-omp appends one pid per spawn. */
	spawnLog: string;
	sessions(): SessionSummary[];
	/** Runs the CLI in-process with `--url` pointed at this stack. */
	run(argv: readonly string[], options?: RunOptions): Promise<CliResult>;
	create(cwd?: string, name?: string): Promise<SessionSummary>;
	stop(): Promise<void>;
}

export interface RunOptions {
	stdin?: string;
	env?: Record<string, string | undefined>;
	/** Omitted `--state-dir` defaults to the stack's temp dir (no secrets file). */
	stateDir?: string;
	timeoutMs?: number;
}

export function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

export async function makeStack(options: { password?: string; childEnv?: Record<string, string> } = {}): Promise<Stack> {
	const stateDir = tempDir("omp-ws-cli-");
	const spawnLog = join(stateDir, "spawns.log");
	// The server's state dir holds the password file, as in the real deployment.
	if (options.password !== undefined) writeServerEnv(stateDir, { OMP_WS_PASSWORD: options.password });
	const hub = await Hub.load({
		stateDir,
		ompPath: FAKE_OMP,
		sessionStoreRoot: join(stateDir, "sessions"),
		childEnv: { FAKE_SPAWN_LOG: spawnLog, FAKE_DELAY_MS: "0", ...options.childEnv },
		log: () => {},
	});
	const auth = new Auth({ ...(options.password !== undefined ? { password: options.password } : {}), listenHost: "127.0.0.1" });
	const http: HttpServer = startHttpServer({
		hub,
		auth,
		hostname: "127.0.0.1",
		port: 0,
		version: "test",
		distDir: join(stateDir, "no-dist"),
		log: () => {},
	});
	const stack: Stack = {
		base: `http://127.0.0.1:${http.port}`,
		hub,
		auth,
		http,
		stateDir,
		spawnLog,
		sessions: () => hub.list(),
		async run(argv, runOptions = {}) {
			let stdout = "", stderr = "";
			const stdin = runOptions.stdin === undefined ? undefined : { isTTY: false, read: async () => runOptions.stdin! };
			const code = await main([...argv, "--url", stack.base, "--state-dir", runOptions.stateDir ?? stateDir], {
				stdout: text => { stdout += text; },
				stderr: text => { stderr += text; },
				...(stdin !== undefined ? { stdin } : {}),
				env: { HOME: process.env.HOME, ...runOptions.env },
			});
			return { code, stdout, stderr };
		},
		async create(cwd, name) {
			const dir = cwd ?? mkdtempSync(join(stateDir, "cwd-"));
			return (await hub.create({ cwd: dir, ...(name !== undefined ? { name } : {}) })).summary();
		},
		async stop() {
			await http.stop();
			await hub.stop();
			rmSync(stateDir, { recursive: true, force: true });
		},
	};
	return stack;
}

/** Number of omp processes the hub spawned (fake-omp writes one line per spawn). */
export async function spawnCount(stack: Stack): Promise<number> {
	const file = Bun.file(stack.spawnLog);
	if (!(await file.exists())) return 0;
	const text = (await file.text()).trim();
	return text === "" ? 0 : text.split("\n").length;
}

/** Polls until the condition holds; a condition, never a guessed duration. */
export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (await predicate()) return;
		await Bun.sleep(20);
	}
	throw new Error("timed out waiting for a condition");
}

/** Waits until the server has an open WebSocket: the CLI connected (watch/answer/send --wait). */
export async function waitForSocket(stack: Stack, count = 1): Promise<void> {
	await waitFor(() => stack.http.server.pendingWebSockets >= count);
}

/** Writes `<stateDir>/secrets/server.env`, as systemd's EnvironmentFile would. */
export function writeServerEnv(stateDir: string, values: Record<string, string>): void {
	mkdirSync(join(stateDir, "secrets"), { recursive: true, mode: 0o700 });
	const body = Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n");
	writeFileSync(join(stateDir, "secrets", "server.env"), `${body}\n`, { mode: 0o600 });
}
