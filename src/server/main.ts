#!/usr/bin/env bun
// omp-ws CLI entry: argument parsing, hub + Feishu bridge + HTTP startup,
// graceful shutdown (closes every omp child over stdin EOF).
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Auth } from "./auth.ts";
import { Hub } from "./hub.ts";
import { expandHome } from "./paths.ts";
import { startHttpServer } from "./http.ts";
import type { LogFn } from "./rpc-client.ts";
import { startFeishuBridge } from "../feishu/index.ts";

const VERSION = "0.1.0";

interface CliOptions {
	hostname: string;
	port: number;
	password: string | undefined;
	promptPassword: boolean;
	stateDir: string;
	allowedHosts: string[];
	ompPath: string;
	publicUrl: string | undefined;
	feishu: boolean;
}


const USAGE = `omp-ws — browser workspace for omp

Usage: omp-ws [options]

Options:
  --listen <host:port>   Listen address (default 127.0.0.1:6007)
  --password [value]     Require a password; without a value, prompts hidden.
                         OMP_WS_PASSWORD is used when set.
  --state-dir <dir>      State directory (default ~/.omp-ws)
  --allowed-host <host>  Extra accepted Host header value (repeatable)
  --omp <path>           omp executable (default omp)
  --public-url <url>     Absolute public base URL (for Feishu deep links)
  --no-feishu            Do not start the Feishu bridge
  --help                 Show this help
`;

function fail(message: string): never {
	console.error(`omp-ws: ${message}`);
	process.exit(1);
}

function parseArgs(argv: string[]): CliOptions {
	const options: CliOptions = {
		hostname: "127.0.0.1",
		port: 6007,
		password: process.env.OMP_WS_PASSWORD,
		promptPassword: false,
		stateDir: join(homedir(), ".omp-ws"),
		allowedHosts: [],
		ompPath: "omp",
		publicUrl: undefined,
		feishu: true,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === undefined) continue;
		const next = (): string => {
			const value = argv[++i];
			if (value === undefined) fail(`${arg} requires a value`);
			return value;
		};
		switch (arg) {
			case "--listen": {
				const value = next();
				const colon = value.lastIndexOf(":");
				if (colon < 0) fail("--listen expects host:port");
				const host = value.slice(0, colon).replace(/^\[|\]$/g, "");
				const port = Number(value.slice(colon + 1));
				if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`Invalid port in --listen: ${value}`);
				options.hostname = host === "" ? "127.0.0.1" : host;
				options.port = port;
				break;
			}
			case "--password": {
				const value = argv[i + 1];
				if (value !== undefined && !value.startsWith("--")) {
					options.password = value;
					i++;
				} else {
					options.promptPassword = true;
				}
				break;
			}
			case "--state-dir":
				options.stateDir = resolve(expandHome(next()));
				break;
			case "--allowed-host":
				options.allowedHosts.push(next());
				break;
			case "--omp": {
				// Children spawn with cwd = session cwd, so path-like values must be
				// resolved now; bare command names keep normal PATH lookup.
				const value = expandHome(next());
				options.ompPath = value.includes("/") ? resolve(value) : value;
				break;
			}
			case "--public-url":
				options.publicUrl = next();
				break;
			case "--no-feishu":
				options.feishu = false;
				break;
			case "--dev":
				break; // reserved for the web dev workflow
			case "--help":
			case "-h":
				console.log(USAGE);
				process.exit(0);
				break;
			default:
				fail(`Unknown option: ${arg}\n\n${USAGE}`);
		}
	}
	return options;
}

/** Reads a password from the terminal without echoing it. */
async function promptHidden(label: string): Promise<string> {
	process.stdout.write(label);
	const stdin = process.stdin;
	if (!stdin.isTTY) {
		// Piped stdin: read one line.
		stdin.setEncoding("utf8");
		let line = "";
		for await (const chunk of stdin) {
			line += chunk;
			if (line.includes("\n")) break;
		}
		process.stdout.write("\n");
		return line.split("\n", 1)[0]!.replace(/\r$/, "");
	}
	stdin.setRawMode(true);
	stdin.resume();
	const { promise, resolve } = Promise.withResolvers<string>();
	let value = "";
	const decoder = new TextDecoder();
	const onData = (chunk: Buffer): void => {
		for (const char of decoder.decode(chunk, { stream: true })) {
			if (char === "\x03") {
				// Ctrl-C
				cleanup();
				process.stdout.write("\n");
				process.exit(130);
			}
			if (char === "\r" || char === "\n") {
				cleanup();
				process.stdout.write("\n");
				resolve(value);
				return;
			}
			if (char === "\x7f" || char === "\b") {
				value = value.replace(/.$/u, "");
				continue;
			}
			value += char;
		}
	};
	const cleanup = (): void => {
		stdin.off("data", onData);
		stdin.setRawMode(false);
		stdin.pause();
	};
	stdin.on("data", onData);
	return promise;
}

function isLoopback(hostname: string): boolean {
	return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}


async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	if (options.promptPassword && !options.password) {
		options.password = await promptHidden("Password: ");
		if (options.password === "") fail("Empty password");
	}
	if (!isLoopback(options.hostname) && (options.password === undefined || options.password === "")) {
		fail(`Refusing to listen on non-loopback ${options.hostname} without a password (--password or OMP_WS_PASSWORD)`);
	}

	const log: LogFn = (level, msg) => {
		const time = new Date().toISOString();
		if (level === "error") console.error(`${time} [${level}] ${msg}`);
		else console.log(`${time} [${level}] ${msg}`);
	};

	const loopback = options.hostname === "0.0.0.0" ? "127.0.0.1" : options.hostname === "::" ? "::1" : options.hostname;
	const childEnv = { OMP_WS_URL: "", OMP_WS_STATE_DIR: options.stateDir };
	const hub = await Hub.load({
		stateDir: options.stateDir,
		ompPath: options.ompPath,
		...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
		childEnv,
		log,
	});


	const auth = new Auth({
		...(options.password !== undefined && options.password !== "" ? { password: options.password } : {}),
		allowedHosts: options.allowedHosts,
		listenHost: options.hostname,
	});
	const http = startHttpServer({
		hub,
		auth,
		hostname: options.hostname,
		port: options.port,
		version: VERSION,
		log,
	});
	childEnv.OMP_WS_URL = `http://${loopback.includes(":") ? `[${loopback}]` : loopback}:${http.port}`;
	log("info", `omp-ws listening on ${http.url}${auth.passwordRequired ? " (password required)" : ""}`);
	let feishu: { stop(): Promise<void> } | null = null;
	if (options.feishu) {
		try {
			feishu = await startFeishuBridge(hub, { stateDir: options.stateDir, log });
			if (feishu) log("info", "Feishu bridge started");
		} catch (err) {
			log("error", `Feishu bridge failed to start: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	let shuttingDown = false;
	const shutdown = (signal: string): void => {
		if (shuttingDown) return;
		shuttingDown = true;
		log("info", `${signal} received; shutting down`);
		void (async () => {
			try {
				await http.stop();
				if (feishu) await feishu.stop();
				await hub.stop();
			} finally {
				process.exit(0);
			}
		})();
	};
	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (import.meta.main) {
	main().catch(err => {
		console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
		process.exit(1);
	});
}
