// Shared state for one CLI invocation: connection, IO, resolved options.
import { homedir } from "node:os";
import type { ClientCommand, SessionSnapshot, SessionSummary } from "../shared/protocol.ts";
import type { CtlClient } from "./client.ts";
import { CtlError, redact } from "./errors.ts";
import { id8 } from "./format.ts";

/** Writes are injected so tests can run `main` in-process. */
export interface CtlIo {
	stdout(text: string): void;
	stderr(text: string): void;
	stdin?: { isTTY?: boolean; read(): Promise<string> } | undefined;
	env?: Record<string, string | undefined> | undefined;
}

export interface Ctx {
	readonly io: CtlIo;
	readonly signal: AbortSignal;
	readonly client: CtlClient;
	/** Global `--json`. */
	readonly json: boolean;
	readonly env: Record<string, string | undefined>;
	readonly selfId: string | undefined;
	/** `--omp-sessions-dir` / `OMP_SESSIONS_DIR` / `~/.omp/agent/sessions`. */
	readonly sessionsRoot: string;
	out(text: string): void;
	err(text: string): void;
}

export function makeOut(ctx: Pick<Ctx, "io">, channel: "stdout" | "stderr"): (text: string) => void {
	return (text: string) => {
		const sanitized = redact(text);
		ctx.io[channel](sanitized.endsWith("\n") ? sanitized : `${sanitized}\n`);
	};
}

export function printJson(ctx: Ctx, value: unknown, indent = 2): void {
	// Redact data before escaping it: replacing characters in serialized JSON can destroy its syntax.
	const json = JSON.stringify(value, (_key, v: unknown) => {
		if (typeof v === "string") return redact(v);
		if (v && typeof v === "object" && !Array.isArray(v)) {
			const fields = Object.entries(v);
			if (fields.some(([key]) => redact(key) !== key)) return Object.fromEntries(fields.map(([key, x]) => [redact(key), x]));
		}
		return v;
	}, indent);
	ctx.io.stdout(`${json}\n`);
}

/** Fresh list; every command that resolves a session or needs guards starts here. */
export async function freshList(ctx: Ctx): Promise<SessionSummary[]> {
	return await ctx.client.list();
}

export async function readSnapshot(ctx: Ctx, sessionId: string, messages?: number): Promise<SessionSnapshot> {
	return await ctx.client.snapshot(sessionId, messages);
}

export interface Guard {
	expectedSessionId?: string;
	expectedHistoryToken?: string;
}

/** Bind to the listed native identity and view, even when historySynced is false, like Feishu. */
export function guardOf(summary: SessionSummary): Guard {
	return { expectedSessionId: summary.ompSessionId, expectedHistoryToken: summary.historyToken };
}

export async function command(ctx: Ctx, sessionId: string, cmd: ClientCommand, timeoutMs?: number): Promise<unknown> {
	return await ctx.client.command(sessionId, cmd, timeoutMs);
}

/** Runs a command and reports the server's refusal as a plain failure (exit 1). */
export async function tryCommand(ctx: Ctx, session: SessionSummary, cmd: ClientCommand, timeoutMs?: number): Promise<unknown> {
	try {
		return await command(ctx, session.id, cmd, timeoutMs);
	} catch (err) {
		if (err instanceof CtlError) throw new CtlError(`${id8(session.id)} ${session.title}: ${err.message}`, err.exit);
		throw err;
	}
}

export function homeDir(env: Record<string, string | undefined>): string {
	return env.HOME ?? homedir();
}

/** `~` expansion for `--cwd`-style paths. */
export function expandHome(path: string, env: Record<string, string | undefined>): string {
	if (path === "~") return homeDir(env);
	if (path.startsWith("~/")) return `${homeDir(env)}${path.slice(1)}`;
	return path;
}

