// Commands that change a session: send, answer, abort, restart, sleep, wake, rename, new.
import { isRecord, messageText, skillPromptText } from "../shared/messages.ts";
import type { ClientCommand, SessionSummary, UiRequest, UiResponse } from "../shared/protocol.ts";
import { Args } from "./args.ts";
import type { Ctx } from "./ctx.ts";
import { expandHome, freshList, guardOf, printJson, readSnapshot, tryCommand } from "./ctx.ts";
import { CtlError, usageError } from "./errors.ts";
import { id8, oneLine } from "./format.ts";
import { resolveSession } from "./resolve.ts";
import { describeDialog, dialogTitle, planAnswer } from "./ui.ts";


export async function cmdSend(ctx: Ctx, args: Args): Promise<number> {
	const target = args.rest[1];
	if (target === undefined) throw usageError("usage: omp-ws-ctl send <session> [text...] [--mode steer|followUp] [--wait]");
	const sessions = await freshList(ctx);
	const session = resolveSession(target, sessions, ctx.selfId);
	const mode = args.value("mode");
	if (mode !== undefined && mode !== "steer" && mode !== "followUp") throw usageError("--mode must be steer or followUp");
	let text = args.rest.slice(2).join(" ");
	if (!text) {
		const stdin = ctx.io.stdin;
		if (stdin === undefined || stdin.isTTY === true) throw usageError("no text to send (pass it as arguments or pipe it on stdin)");
		text = (await stdin.read()).replace(/\n$/, "");
	}
	if (!text.trim()) throw usageError("the prompt text is empty");
	if (session.id === ctx.selfId && !args.flag("allow-self")) {
		throw new CtlError("refusing to send to this session itself (it would loop); use --allow-self if that is intended", 2);
	}
	// The server only applies streamingBehavior when queuing/dispatching. If another client
	// starts a turn after our list read, an unqualified send must still not interrupt it.
	const effective = mode ?? "followUp";
	const prompt: Extract<ClientCommand, { type: "prompt" }> = { type: "prompt", text, ...guardOf(session), mode: effective };
	if (!args.flag("wait")) {
		await tryCommand(ctx, session, prompt);
		if (ctx.json) printJson(ctx, { ok: true, session: session.id, mode: effective });
		else ctx.out(`sent to ${id8(session.id)} ${session.title}`);
		return 0;
	}
	const seconds = Number(args.value("timeout") ?? "1800");
	if (!Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2 ** 31 - 1) throw usageError("--timeout needs a positive duration within the timer range");
	return waitForTurn(ctx, session, prompt, seconds, args.flag("wait-through-dialogs"));
}

async function waitForTurn(ctx: Ctx, session: SessionSummary, prompt: Extract<ClientCommand, { type: "prompt" }>, seconds: number, throughDialogs: boolean): Promise<number> {
	type Result = { status: unknown; text: string; error?: string };
	const early = new Map<string, Result>(); // A fast child can finish before cmd_result gets to the WS.
	const completion = Promise.withResolvers<Result>();
	const interrupt = Promise.withResolvers<UiRequest>();
	// Servers predating promptId have only the authored row and agent_end. Exact text
	// cannot distinguish two identical concurrent submissions on such a server.
	const legacy = Promise.withResolvers<Result>();
	const expected = prompt.text.trim().replace(/^\/queue\s+/, "");
	const local = /^\/(?:clear|restart|sleep|suspend|wake)$/i.test(prompt.text.trim()) || /^\/btw(?:\s|$)/i.test(prompt.text.trim());
	let legacyRow = false;
	let promptId: string | undefined, lastText = "", yieldedText = "", stopped = false;
	const timer = setTimeout(() => interrupt.reject(new CtlError(`timed out after ${seconds}s; the prompt may still run`, 3)), seconds * 1000);
	const onDialogs = (pending: readonly UiRequest[]) => { if (!throughDialogs && pending[0]) interrupt.resolve(pending[0]); };
	const off = ctx.client.onFrame(frame => {
		if (frame.t === "snapshot" && frame.sessionId === session.id) onDialogs(frame.snapshot.pendingUi);
		if (frame.t !== "event" || frame.sessionId !== session.id) return;
		const event = frame.event;
		if (event.kind === "ui_pending") onDialogs(event.pendingUi);
		else if (!local && (event.kind === "reset" || event.kind === "summary" && ["exited", "error"].includes(event.summary.status))) interrupt.reject(new CtlError("the session changed or exited during the wait"));
		else if (event.kind === "message") {
			const m = event.message.message;
			if (m.role === "assistant") lastText = messageText(m);
			else if (promptId === undefined && (m.attribution === undefined || m.attribution === "user") && (skillPromptText(m) ?? (m.role === "user" ? messageText(m) : undefined))?.trim() === expected) legacyRow = true;
		}
		else if (event.kind === "omp") {
			const f = event.frame;
			if (f.type === "agent_start") lastText = "";
			if (f.type === "agent_end" && (f.yielded ?? f.isTerminal) !== false) {
				yieldedText = lastText;
				if (legacyRow) legacy.resolve({ status: "completed", text: lastText });
			}
			if (f.type === "prompt_result" && typeof f.id === "string") {
				const result = { status: f.status, text: f.agentInvoked === true ? yieldedText : "", error: isRecord(f.error) && typeof f.error.message === "string" ? f.error.message : undefined };
				if (f.id === promptId) completion.resolve(result);
				else if (promptId === undefined) early.set(f.id, result);
			}
		}
	});
	const offClose = ctx.client.onClose(() => interrupt.reject(new CtlError("connection closed during the wait")));
	try {
		const run = async (): Promise<Result> => {
			await ctx.client.subscribe(session.id);
			if (stopped) throw new CtlError("wait ended before sending");
			const ack = await tryCommand(ctx, session, prompt, 0);
			if (isRecord(ack) && (ack.agentInvoked === false || typeof ack.notice === "string" || local && !ack.promptId)) {
				return { status: "completed", text: isRecord(ack) && typeof ack.notice === "string" ? ack.notice : "" };
			}
			if (!isRecord(ack) || typeof ack.promptId !== "string") return await legacy.promise;
			promptId = ack.promptId;
			const result = early.get(promptId);
			early.clear();
			return result ?? await completion.promise;
		};
		const result = await Promise.race([run(), interrupt.promise]);
		if ("method" in result) {
			if (ctx.json) printJson(ctx, { session: session.id, pendingUi: [result], status: "waiting" });
			else for (const line of describeDialog(result, session.id)) ctx.out(line);
			return 4;
		}
		if (result.status !== "completed") throw new CtlError(result.error ?? `prompt ${String(result.status)}`);
		if (ctx.json) printJson(ctx, { ok: true, session: session.id, reply: result.text });
		else ctx.out(result.text || "(completed without assistant text)");
		return 0;
	} finally {
		stopped = true;
		clearTimeout(timer);
		off();
		offClose();
	}
}

export async function cmdAnswer(ctx: Ctx, args: Args): Promise<number> {
	const [, target, ...extra] = args.rest;
	if (target === undefined) throw usageError("usage: omp-ws-ctl answer <session> [--id ID] (--yes|--no|--choose …|--text …|--answer …|--field …|--cancel|--raw …)");
	if (extra.length > 0) throw usageError(`unexpected argument: ${extra[0]}`);
	const sessions = await freshList(ctx);
	const session = resolveSession(target, sessions, ctx.selfId);
	const snapshot = await readSnapshot(ctx, session.id, 0);
	const wanted = args.value("id");
	const request = wanted === undefined ? snapshot.pendingUi[0] : snapshot.pendingUi.find(ui => ui.id === wanted);
	if (request === undefined) {
		if (snapshot.pendingUi.length === 0) throw new CtlError(`${id8(session.id)} has no pending dialog`, 1);
		throw new CtlError(`no pending dialog with id ${wanted}. Pending: ${snapshot.pendingUi.map(ui => ui.id).join(", ")}`, 2);
	}
	const plan = await planAnswer(request, { options: args, readStdin: () => readStdin(ctx) });
	if (plan.kind === "single") {
		await submit(ctx, session, plan.response);
		if (ctx.json) printJson(ctx, { ok: true, session: session.id, id: request.id });
		else ctx.out(`answered ${request.id} [${request.method}] "${oneLine(dialogTitle(request), 80)}"`);
		return 0;
	}
	// Each click is a separate native dialog. Never guess a closing action or send
	// another value to a different picker; the user must explicitly select each one.
	let current = request;
	const seen = new Set(snapshot.pendingUi.map(ui => ui.id));
	for (const [index, value] of plan.values.entries()) {
		if (current.method !== "select" || !current.options.includes(value)) throw new CtlError("checkbox options changed; inspect `ui` before continuing");
		await submit(ctx, session, { id: current.id, value });
		if (index + 1 < plan.values.length) {
			current = await nextCheckbox(ctx, session.id, current, seen);
			seen.add(current.id);
		}
	}
	if (ctx.json) printJson(ctx, { ok: true, session: session.id, id: request.id, chosen: plan.values.length });
	else ctx.out(`answered ${request.id} with ${plan.values.length} choice(s)`);
	return 0;
}

async function nextCheckbox(ctx: Ctx, sessionId: string, previous: Extract<UiRequest, { method: "select" }>, seen: ReadonlySet<string>): Promise<UiRequest> {
	const deadline = Date.now() + 15_000;
	do {
		const { pendingUi } = await readSnapshot(ctx, sessionId, 0);
		const matches = pendingUi.filter(ui => ui.method === "select" && ui.selectionMarker === "checkbox" && ui.title === previous.title && !seen.has(ui.id));
		if (matches.length === 1) return matches[0]!;
		if (matches.length > 1) throw new CtlError("ambiguous checkbox dialog; inspect `ui` before continuing");
		await Bun.sleep(100);
	} while (Date.now() < deadline);
	throw new CtlError("the checkbox dialog did not reappear; inspect `ui`", 3);
}

async function submit(ctx: Ctx, session: SessionSummary, response: UiResponse): Promise<void> {
	await tryCommand(ctx, session, { type: "ui_response", response });
}

async function readStdin(ctx: Ctx): Promise<string> {
	const stdin = ctx.io.stdin;
	if (stdin === undefined || stdin.isTTY === true) throw usageError("--text is required (stdin is a terminal)");
	return (await stdin.read()).replace(/\n$/, "");
}

export async function cmdAbort(ctx: Ctx, args: Args): Promise<number> {
	const session = await target(ctx, args, "abort <session> [--restore-queue]");
	await tryCommand(ctx, session, args.flag("restore-queue") ? { type: "abort_and_restore_queue" } : { type: "abort" });
	return done(ctx, session, "abort requested", { aborted: true });
}

export async function cmdRestart(ctx: Ctx, args: Args): Promise<number> {
	const session = await target(ctx, args, "restart <session>");
	await tryCommand(ctx, session, { type: "restart", ...guardOf(session) });
	return done(ctx, session, "restarted", { restarted: true });
}

export async function cmdSleep(ctx: Ctx, args: Args): Promise<number> {
	const session = await target(ctx, args, "sleep <session>");
	const result = await tryCommand(ctx, session, { type: "suspend", ...guardOf(session) });
	const warning = isRecord(result) && typeof result.warning === "string" ? result.warning : undefined;
	if (warning !== undefined) ctx.err(`warning: ${warning}`);
	return done(ctx, session, "closed (process stopped; still listed as suspended)", { suspended: true, warning: warning ?? null });
}

export async function cmdWake(ctx: Ctx, args: Args): Promise<number> {
	const session = await target(ctx, args, "wake <session>");
	const result = await tryCommand(ctx, session, { type: "wake" });
	return done(ctx, session, "woken", { woken: true, ompSessionId: isRecord(result) && typeof result.sessionId === "string" ? result.sessionId : session.ompSessionId });
}

export async function cmdRename(ctx: Ctx, args: Args): Promise<number> {
	const [, target0, ...nameParts] = args.rest;
	const name = nameParts.join(" ").trim();
	if (target0 === undefined || !name) throw usageError("usage: omp-ws-ctl rename <session> <name>");
	const session = await resolveTarget(ctx, target0);
	await tryCommand(ctx, session, { type: "rename", name });
	return done(ctx, session, `renamed to "${oneLine(name, 80)}"`, { renamed: true, name });
}

export async function cmdFold(ctx: Ctx, args: Args, folded: boolean): Promise<number> {
	const verb = folded ? "fold" : "unfold";
	const session = await target(ctx, args, `${verb} <session>`);
	await tryCommand(ctx, session, { type: "fold", folded });
	return done(ctx, session, folded ? "folded in the sidebar" : "unfolded", { folded });
}

export async function cmdNew(ctx: Ctx, args: Args): Promise<number> {
	if (args.rest.length > 1) throw usageError(`unexpected argument: ${args.rest[1]}`);
	const cwd = args.value("cwd");
	const ephemeral = args.flag("ephemeral");
	if (cwd === undefined && !ephemeral) throw usageError("new needs --cwd DIR (or --ephemeral)");
	const body: Record<string, unknown> = {};
	if (cwd !== undefined) body.cwd = expandHome(cwd, ctx.env);
	if (ephemeral) body.ephemeral = true;
	for (const [flag, key] of [["name", "name"], ["model", "model"], ["thinking", "thinkingLevel"], ["preset", "preset"], ["resume", "resumeSessionId"]] as const) {
		const value = args.value(flag);
		if (value !== undefined) body[key] = value;
	}
	const created = await ctx.client.createSession(body);
	if (ctx.json) {
		printJson(ctx, created);
		return 0;
	}
	ctx.out(created.id);
	return 0;
}

async function resolveTarget(ctx: Ctx, arg: string | undefined): Promise<SessionSummary> {
	if (arg === undefined) throw usageError("a session argument is required");
	return resolveSession(arg, await freshList(ctx), ctx.selfId);
}

/** The single session argument of a command, rejecting extra positionals. */
async function target(ctx: Ctx, args: Args, usage: string): Promise<SessionSummary> {
	const [, arg, ...extra] = args.rest;
	if (arg === undefined) throw usageError(`usage: omp-ws-ctl ${usage}`);
	if (extra.length > 0) throw usageError(`unexpected argument: ${extra[0]}`);
	return resolveTarget(ctx, arg);
}

function done(ctx: Ctx, session: SessionSummary, message: string, json: Record<string, unknown>): number {
	if (ctx.json) {
		printJson(ctx, { ok: true, session: id8(session.id), ...json });
		return 0;
	}
	ctx.out(`${id8(session.id)} ${session.title}: ${message}`);
	return 0;
}

