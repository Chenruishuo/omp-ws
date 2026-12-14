#!/usr/bin/env bun
// omp-ws-ctl: list, inspect and drive the sessions of a running omp-ws server.
// See docs/CTL.md for usage and the design notes on the tricky parts.
import { Args } from "./args.ts";
import { DEFAULT_URL, CtlClient, stateDirFrom } from "./client.ts";
import { cmdList, cmdModel, cmdStatus, cmdSubagent, cmdSubagents, cmdTail, cmdUi } from "./cmd-read.ts";
import { cmdAbort, cmdAnswer, cmdFold, cmdNew, cmdRename, cmdRestart, cmdSend, cmdSleep, cmdWake } from "./cmd-write.ts";
import type { CtlIo, Ctx } from "./ctx.ts";
import { makeOut } from "./ctx.ts";
import { CtlError, errorMessage, redact, registerSecret, withSecrets } from "./errors.ts";
import { defaultSessionsRoot } from "./offline.ts";
import { cmdWatch } from "./watch.ts";

export type { CtlIo };

const USAGE = `omp-ws-ctl — monitor and drive the sessions of an omp-ws server

usage: omp-ws-ctl [--url URL] [--state-dir DIR] [--json] <command> [args]

read:
  list                                   all sessions, running first
  status <session>                       summary, tools, subagents, queue, dialogs
  tail <session> [-n N] [--full] [--wake] last N transcript rows
  ui <session>                           pending dialogs with how to answer them
  model <session> [query|provider/id[:thinking]]  list or switch the model
  subagents <session>                    list subagents
  subagent <session> <id> log [--from-byte B] | steer <msg> | cancel

act:
  send <session> [text...] [--mode steer|followUp] [--wait [--timeout SEC]]
                                         send input; --wait prints the reply
  answer <session> [--id ID] --yes|--no|--choose N|--text T|--answer q1=1|--field k=v|--cancel|--raw JSON
  abort <session> [--restore-queue]      stop the running turn
  restart <session>                      restart the omp process in place
  sleep <session>                        stop the process, keep the session parked
  wake <session>                         spawn the process again
  rename <session> <name>                set the session title
  fold <session> | unfold <session>      tuck into / take out of the sidebar's folded group
  new --cwd DIR [--name N] [--model M] [--thinking L] [--preset P] [--resume ID] [--ephemeral]
                                         create a session, print its id

watch (opt-in):
  watch [--on done,waiting,error,exited,stalled|all] [--session S]... [--exclude S]...
        [--stall-after 15m] [--dedupe 10s] [--once] [--timeout SEC]
        [--notify-session S] [--notify-batch 5s] [--exec CMD]

<session> is \`self\` ($OMP_WS_SESSION_ID), an id, an id prefix (≥4 chars), a title,
or a title substring. Ambiguous matches exit 2 and list the candidates.

globals: --url URL (OMP_WS_URL, default ${DEFAULT_URL}), --state-dir DIR
         (OMP_WS_STATE_DIR, default ~/.omp-ws), --json, --omp-sessions-dir DIR
         (OMP_SESSIONS_DIR, default ~/.omp/agent/sessions)
password: OMP_WS_PASSWORD, else <state-dir>/secrets/server.env (never use argv)

exit codes: 0 ok, 1 error, 2 usage or ambiguity, 3 timeout, 4 waiting for a dialog
`;

/** Commands that reach the server; `--help` and `--version` do not. */
const COMMANDS: Record<string, readonly string[]> = {
	list: [], status: [], ui: [], subagents: [], restart: [], sleep: [], wake: [], rename: [], fold: [], unfold: [],
	tail: ["n", "full", "wake"], model: ["limit"], subagent: ["from-byte"], abort: ["restore-queue"],
	send: ["mode", "allow-self", "wait", "timeout", "wait-through-dialogs"],
	answer: ["id", "yes", "no", "choose", "text", "answer", "custom", "field", "cancel", "raw"],
	new: ["cwd", "name", "model", "thinking", "preset", "resume", "ephemeral"],
	watch: ["on", "include-self", "session", "exclude", "stall-after", "dedupe", "once", "timeout", "notify-session", "notify-batch", "exec"],
};
const GLOBALS = ["url", "state-dir", "omp-sessions-dir", "json", "version", "help"];

export async function main(argv: string[], io: CtlIo): Promise<number> {
	return withSecrets(() => runMain(argv, io));
}

async function runMain(argv: string[], io: CtlIo): Promise<number> {
	const env = io.env ?? process.env;
	registerSecret(env.OMP_WS_PASSWORD);
	const out = makeOut({ io }, "stdout");
	const err = makeOut({ io }, "stderr");
	let client: CtlClient | undefined;
	let signal: (() => void) | undefined;
	const controller = new AbortController();
	try {
		const args = new Args(argv);
		if (args.flag("version")) {
			out(await version());
			return 0;
		}
		if (args.flag("help") || args.rest.length === 0) {
			out(USAGE.trimEnd());
			return 0;
		}
		const name = args.rest[0]!;
		if (!Object.hasOwn(COMMANDS, name)) throw new CtlError(`unknown command "${name}"\n\n${USAGE.trimEnd()}`, 2);
		for (const flag of args.given()) if (!GLOBALS.includes(flag) && !COMMANDS[name]!.includes(flag)) throw new CtlError(`--${flag} does not apply to ${name}`, 2);
		if (name === "send" && !args.flag("wait") && (args.flag("timeout") || args.flag("wait-through-dialogs"))) throw new CtlError("--timeout and --wait-through-dialogs require --wait", 2);
		client = new CtlClient({
			baseUrl: args.value("url") ?? env.OMP_WS_URL ?? DEFAULT_URL,
			stateDir: args.value("state-dir") ?? stateDirFrom(env),
			env,
		});
		const ctx: Ctx = {
			signal: controller.signal,
			io,
			client,
			json: args.flag("json"),
			env,
			selfId: env.OMP_WS_SESSION_ID,
			sessionsRoot: args.value("omp-sessions-dir") ?? defaultSessionsRoot(env),
			out,
			err,
		};
		const interrupted = Promise.withResolvers<number>();
		signal = () => { controller.abort(); interrupted.resolve(130); };
		process.on("SIGINT", signal);
		process.on("SIGTERM", signal);
		await client.login(); // A signal during login must not strand a freshly issued cookie.
		if (controller.signal.aborted) return 130;
		if (name === "watch") return await run(ctx, name, args);
		return await Promise.race([interrupted.promise, run(ctx, name, args)]);
	} catch (failure) {
		err(`omp-ws-ctl: ${redact(errorMessage(failure))}`);
		return failure instanceof CtlError ? failure.exit : 1;
	} finally {
		controller.abort();
		if (client !== undefined) {
			client.close();
			await client.logout();
		}
		if (signal !== undefined) { process.off("SIGINT", signal); process.off("SIGTERM", signal); }
	}
}

async function version(): Promise<string> {
	const pkg = (await import("../../package.json")).default as { version?: string };
	return pkg.version ?? "unknown";
}

async function run(ctx: Ctx, name: string, args: Args): Promise<number> {
	switch (name) {
		case "list": return await cmdList(ctx, args);
		case "status": return await cmdStatus(ctx, args);
		case "tail": return await cmdTail(ctx, args);
		case "ui": return await cmdUi(ctx, args);
		case "model": return await cmdModel(ctx, args);
		case "subagents": return await cmdSubagents(ctx, args);
		case "subagent": return await cmdSubagent(ctx, args);
		case "send": return await cmdSend(ctx, args);
		case "answer": return await cmdAnswer(ctx, args);
		case "abort": return await cmdAbort(ctx, args);
		case "restart": return await cmdRestart(ctx, args);
		case "sleep": return await cmdSleep(ctx, args);
		case "wake": return await cmdWake(ctx, args);
		case "rename": return await cmdRename(ctx, args);
		case "fold": return await cmdFold(ctx, args, true);
		case "unfold": return await cmdFold(ctx, args, false);
		case "new": return await cmdNew(ctx, args);
		case "watch": return await cmdWatch(ctx, args);
		default: throw new CtlError(`unknown command "${name}"`, 2);
	}
}


if (import.meta.main) {
	// stdin is read only when a command needs it (send/answer without inline text).
	const stdin = Bun.stdin.stream();
	const io: CtlIo = {
		stdout: (text: string) => {
			process.stdout.write(text);
		},
		stderr: (text: string) => {
			process.stderr.write(text);
		},
		stdin: {
			isTTY: process.stdin.isTTY === true,
			read: async () => {
				const chunks: Uint8Array[] = [];
				for await (const chunk of stdin) chunks.push(chunk as Uint8Array);
				return Buffer.concat(chunks).toString("utf8");
			},
		},
		env: process.env,
	};
	process.exitCode = await main(process.argv.slice(2), io);
}
