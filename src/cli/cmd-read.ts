// Read-only commands: list, status, tail, model (list), subagents, subagent, ui.
import { isRecord, toolCallLabel } from "../shared/messages.ts";
import type { DisplayMessage, SessionSummary, SubagentInfo, UiRequest } from "../shared/protocol.ts";
import { Args } from "./args.ts";
import { usageError } from "./errors.ts";
import type { Ctx } from "./ctx.ts";
import { command, freshList, printJson, readSnapshot } from "./ctx.ts";
import { age, clipLines, duration, id8, oneLine, rowLines, shortHome, sortForList, summaryLine, visibleText } from "./format.ts";
import { findSessionFile, readOfflineTail } from "./offline.ts";
import { resolveSession } from "./resolve.ts";
import { describeDialog } from "./ui.ts";

const MODEL_LIST_LIMIT = 15;
const OFFLINE_LABEL = "(offline: from session file, process not running)";

export async function cmdList(ctx: Ctx, args: Args): Promise<number> {
	const positional = args.rest.slice(1);
	if (positional.length > 0) throw usageError(`unexpected argument: ${positional[0]}`);
	const sessions = await freshList(ctx);
	if (ctx.json) {
		printJson(ctx, sortForList(sessions));
		return 0;
	}
	if (sessions.length === 0) {
		ctx.out("no sessions");
		return 0;
	}
	const now = Date.now();
	for (const summary of sortForList(sessions)) ctx.out(summaryLine(summary, ctx.selfId, now));
	return 0;
}

export async function cmdStatus(ctx: Ctx, args: Args): Promise<number> {
	const [, target, ...extra] = args.rest;
	if (target === undefined) throw usageError("usage: omp-ws-ctl status <session>");
	if (extra.length > 0) throw usageError(`unexpected argument: ${extra[0]}`);
	const sessions = await freshList(ctx);
	const session = resolveSession(target, sessions, ctx.selfId);
	// The snapshot route never spawns omp, so a dormant session stays dormant.
	const snapshot = await readSnapshot(ctx, session.id, 0);
	const summary = snapshot.summary;
	const queued = snapshot.state?.queuedMessages;
	const contextPercent = snapshot.state?.contextUsage?.percent ?? summary.contextPercent;
	const streaming = snapshot.streaming ? visibleText(snapshot.streaming.message) : "";
	const report = {
		session: summary,
		runningTools: snapshot.runningTools,
		subagents: snapshot.subagents,
		queued: { steering: queued?.steering ?? [], followUp: queued?.followUp ?? [] },
		pendingUi: snapshot.pendingUi,
		contextPercent: contextPercent ?? null,
		streaming: streaming ? oneLine(streaming, 300) : null,
		error: summary.error ?? null,
		offline: !snapshot.hasMore && isOffline(summary, snapshot.messages),
	};
	if (ctx.json) {
		printJson(ctx, report);
		return 0;
	}
	const now = Date.now();
	const model = summary.model ? `${summary.model.provider}/${summary.model.id}` : "unknown";
	ctx.out(`${id8(summary.id)}  ${summary.title}`);
	ctx.out(`  id ${summary.id}`);
	ctx.out(`  status ${summary.status}${summary.status === "dormant" ? " (no process; run `wake` to start one)" : ""}`);
	ctx.out(`  omp ${summary.ompSessionId}${summary.historySynced === false ? " (history not loaded)" : ""}`);
	ctx.out(`  cwd ${shortHome(summary.cwd)}`);
	ctx.out(`  model ${model}${summary.thinkingLevel ? ` thinking ${summary.thinkingLevel}` : ""}`);
	if (contextPercent !== undefined) ctx.out(`  context ${Math.round(contextPercent)}%`);
	ctx.out(`  last activity ${age(summary.lastActivityAt, now)} ago${summary.feishuLinked ? " · feishu-linked" : ""}${summary.ephemeral ? " · ephemeral" : ""}`);
	if (summary.runStartedAt !== undefined) ctx.out(`  run ${duration(now - summary.runStartedAt)}${summary.lastProgressAt !== undefined ? `, last progress ${age(summary.lastProgressAt, now)} ago` : ""}`);
	if (summary.error) ctx.out(`  error ${oneLine(summary.error, 500)}`);
	if (snapshot.runningTools.length > 0) {
		ctx.out("  running tools:");
		for (const tool of snapshot.runningTools) ctx.out(`    ${toolCallLabel(tool.toolName, tool.args)} (${age(tool.startedAt, now)} ago)`);
	}
	if (snapshot.subagents.length > 0) {
		ctx.out("  subagents:");
		for (const sub of snapshot.subagents) ctx.out(`    ${sub.id} ${sub.status}${subagentLabel(sub) ? ` — ${subagentLabel(sub)}` : ""}`);
	}
	for (const text of queued?.steering ?? []) ctx.out(`  queued steer: ${oneLine(text, 200)}`);
	for (const text of queued?.followUp ?? []) ctx.out(`  queued followUp: ${oneLine(text, 200)}`);
	if (snapshot.pendingUi.length > 0) {
		ctx.out("  pending dialogs:");
		for (const request of snapshot.pendingUi) for (const line of describeDialog(request, session.id, false)) ctx.out(`    ${line}`);
		ctx.out(`    → omp-ws-ctl ui ${target}`);
	}
	if (streaming) ctx.out(`  streaming: ${oneLine(streaming, 300)}`);
	if (report.offline) ctx.out("  transcript: empty in this process; `tail` reads it offline from the omp session file");
	return 0;
}


/** A session whose transcript is only on disk (never loaded into this server process). */
function isOffline(summary: SessionSummary, messages: readonly DisplayMessage[]): boolean {
	if (messages.length > 0) return false;
	return summary.status === "dormant" || summary.status === "suspended" || summary.status === "exited" || summary.status === "error";
}

function subagentLabel(info: SubagentInfo): string | undefined {
	for (const key of ["name", "task", "title", "kind", "agent", "label", "description"]) {
		const value = info[key];
		if (typeof value === "string" && value) return oneLine(value, 100);
	}
	return undefined;
}

export async function cmdTail(ctx: Ctx, args: Args): Promise<number> {
	const [, target, ...extra] = args.rest;
	if (target === undefined) throw usageError("usage: omp-ws-ctl tail <session> [-n N] [--full] [--wake]");
	if (extra.length > 0) throw usageError(`unexpected argument: ${extra[0]}`);
	const count = Number(args.value("n") ?? "10");
	if (!Number.isInteger(count) || count <= 0) throw usageError("--n needs a positive integer");
	const full = args.flag("full");
	const sessions = await freshList(ctx);
	const session = resolveSession(target, sessions, ctx.selfId);
	if (args.flag("wake")) await command(ctx, session.id, { type: "wake" });
	const snapshot = await readSnapshot(ctx, session.id, count);
	let rows: DisplayMessage[] = snapshot.messages;
	let hasMore = snapshot.hasMore;
	let offlinePath: string | undefined;
	const offline = isOffline(snapshot.summary, rows);
	if (offline) {
		const file = await findSessionFile(ctx.sessionsRoot, snapshot.summary.ompSessionId);
		if (file !== undefined) {
			const tail = await readOfflineTail(file, count);
			rows = tail.rows;
			hasMore = tail.hasMore;
			offlinePath = tail.path;
		} else {
			rows = [];
			hasMore = false;
		}
	} else if (count > rows.length && hasMore) {
		const pages = [rows];
		let length = rows.length, before = rows[0]?.index ?? 0;
		while (length < count && hasMore && before > 0) {
			const page = await command(ctx, session.id, { type: "older_messages", before, limit: count - length });
			if (!isRecord(page) || !Array.isArray(page.messages) || !page.messages.length) break;
			const older = page.messages as DisplayMessage[];
			pages.push(older);
			length += older.length;
			before = older[0]!.index;
			hasMore = page.hasMore === true;
		}
		rows = pages.reverse().flat();
	}
	const shown = rows.slice(-count);
	if (full && !offline) {
		for (const row of shown) {
			const msg = row.message;
			if (msg.elided === true && msg.role === "toolResult" && typeof msg.toolCallId === "string") {
				const detail = await command(ctx, session.id, { type: "tool_detail", toolCallId: msg.toolCallId });
				if (isRecord(detail) && isRecord(detail.result)) row.message = detail.result as DisplayMessage["message"];
			}
		}
	}
	if (ctx.json) {
		printJson(ctx, {
			session: snapshot.summary,
			rows: shown,
			hasMore: hasMore || rows.length > shown.length,
			offline: offline ? { path: offlinePath ?? null } : null,
			streaming: snapshot.streaming?.message ?? null,
			runningTools: snapshot.runningTools,
			pendingUi: snapshot.pendingUi,
		});
		return 0;
	}
	const header = `${id8(snapshot.summary.id)} ${snapshot.summary.title} · ${snapshot.summary.status} · last ${shown.length} of ${rows.length + (hasMore ? "+" : "")}`;
	ctx.out(header);
	if (offline) ctx.out(OFFLINE_LABEL);
	for (const row of shown) for (const line of rowLines(row, full)) ctx.out(line);
	if (shown.length === 0) ctx.out("(no transcript rows)");
	if (snapshot.streaming) {
		const text = visibleText(snapshot.streaming.message);
		if (text.trim()) ctx.out(`streaming: ${clipLines(text, full ? 400 : 10, 4000)}`);
	}
	for (const tool of snapshot.runningTools) ctx.out(`running: ${toolCallLabel(tool.toolName, tool.args)} (${age(tool.startedAt)} ago)`);
	if (snapshot.pendingUi.length > 0) ctx.out(`→ answer with: omp-ws-ctl ui ${target}`);
	return 0;
}

export async function cmdUi(ctx: Ctx, args: Args): Promise<number> {
	const [, target, ...extra] = args.rest;
	if (target === undefined) throw usageError("usage: omp-ws-ctl ui <session>");
	if (extra.length > 0) throw usageError(`unexpected argument: ${extra[0]}`);
	const sessions = await freshList(ctx);
	const session = resolveSession(target, sessions, ctx.selfId);
	const snapshot = await readSnapshot(ctx, session.id, 0);
	if (ctx.json) {
		printJson(ctx, { session: snapshot.summary, pendingUi: snapshot.pendingUi });
		return 0;
	}
	if (snapshot.pendingUi.length === 0) {
		ctx.out(`${id8(session.id)} ${session.title}: no pending dialogs`);
		return 0;
	}
	ctx.out(`${id8(session.id)} ${session.title}: ${snapshot.pendingUi.length} pending dialog(s)`);
	for (const request of snapshot.pendingUi) {
		ctx.out("");
		for (const line of describeDialog(request, session.id)) ctx.out(line);
	}
	return 0;
}

/** Mirrors the bridge's handleModel: an exact `provider/id[:thinking]` switches, anything else lists. */
export async function cmdModel(ctx: Ctx, args: Args): Promise<number> {
	const target = args.rest[1];
	if (target === undefined) throw usageError("usage: omp-ws-ctl model <session> [query | provider/id[:thinking]]");
	const query = args.rest.slice(2).join(" ").trim();
	const sessions = await freshList(ctx);
	const session = resolveSession(target, sessions, ctx.selfId);
	const spec = query ? parseModelSpec(query) : undefined;
	if (spec !== undefined) {
		const result = await command(ctx, session.id, {
			type: "set_model",
			provider: spec.provider,
			modelId: spec.id,
			...(spec.thinkingLevel !== undefined ? { thinkingLevel: spec.thinkingLevel } : {}),
		});
		const provider = isRecord(result) && typeof result.provider === "string" ? result.provider : spec.provider;
		const id = isRecord(result) && typeof result.id === "string" ? result.id : spec.id;
		if (ctx.json) printJson(ctx, { session: id8(session.id), model: { provider, id }, thinkingLevel: spec.thinkingLevel ?? null });
		else ctx.out(`model switched to ${provider}/${id}${spec.thinkingLevel ? ` (thinking ${spec.thinkingLevel})` : ""} for ${id8(session.id)}`);
		return 0;
	}
	const limit = Number(args.value("limit") ?? String(MODEL_LIST_LIMIT));
	if (!Number.isSafeInteger(limit) || limit <= 0) throw usageError("--limit needs a positive integer");
	const data = await command(ctx, session.id, { type: "model_picker", ...(query ? { query } : {}), limit });
	const rows = isRecord(data) && Array.isArray(data.rows) ? data.rows.filter(isRecord) : [];
	const total = isRecord(data) && typeof data.total === "number" ? data.total : rows.length;
	const current = session.model;
	if (ctx.json) {
		printJson(ctx, { session: id8(session.id), current: current ?? null, rows, total });
		return 0;
	}
	ctx.out(current ? `current: ${current.provider}/${current.id}` : "current model unknown");
	if (rows.length === 0) {
		ctx.out(`no models match "${query}"`);
		return 0;
	}
	for (const [index, row] of rows.entries()) {
		if (typeof row.provider !== "string" || typeof row.id !== "string") continue;
		const name = typeof row.name === "string" && row.name !== row.id ? ` — ${row.name}` : "";
		ctx.out(`${index + 1}. ${row.provider}/${row.id}${name}${row.current === true ? " ← current" : ""}`);
	}
	if (total > rows.length) ctx.out(`(${total - rows.length} more; narrow with a query)`);
	ctx.out(`switch: omp-ws-ctl model ${target} provider/id[:thinking]`);
	return 0;
}

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"]);

/** `provider/id[:thinking]`; anything else is a search query. */
export function parseModelSpec(spec: string): { provider: string; id: string; thinkingLevel?: string } | undefined {
	if (/\s/.test(spec)) return undefined;
	const slash = spec.indexOf("/");
	if (slash <= 0 || slash === spec.length - 1) return undefined;
	const provider = spec.slice(0, slash);
	let id = spec.slice(slash + 1);
	let thinkingLevel: string | undefined;
	const colon = id.lastIndexOf(":");
	if (colon > 0 && THINKING_LEVELS.has(id.slice(colon + 1).toLowerCase())) {
		thinkingLevel = id.slice(colon + 1).toLowerCase();
		id = id.slice(0, colon);
	}
	return { provider, id, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) };
}

export async function cmdSubagents(ctx: Ctx, args: Args): Promise<number> {
	const [, target, ...extra] = args.rest;
	if (target === undefined) throw usageError("usage: omp-ws-ctl subagents <session>");
	if (extra.length > 0) throw usageError(`unexpected argument: ${extra[0]}`);
	const sessions = await freshList(ctx);
	const session = resolveSession(target, sessions, ctx.selfId);
	const snapshot = await readSnapshot(ctx, session.id);
	if (ctx.json) {
		printJson(ctx, snapshot.subagents);
		return 0;
	}
	if (snapshot.subagents.length === 0) {
		ctx.out(`${id8(session.id)} ${session.title}: no subagents`);
		return 0;
	}
	for (const sub of snapshot.subagents) ctx.out(`${sub.id} · ${sub.status}${subagentLabel(sub) ? ` · ${subagentLabel(sub)}` : ""}`);
	return 0;
}

export async function cmdSubagent(ctx: Ctx, args: Args): Promise<number> {
	const [, target, subagentId, action, ...rest] = args.rest;
	if (target === undefined || subagentId === undefined || action === undefined) {
		throw usageError("usage: omp-ws-ctl subagent <session> <id> log [--from-byte B] | steer <msg> | cancel");
	}
	const sessions = await freshList(ctx);
	const session = resolveSession(target, sessions, ctx.selfId);
	if (action !== "steer" && rest.length) throw usageError(`unexpected argument: ${rest[0]}`);
	if (action !== "log" && args.value("from-byte") !== undefined) throw usageError("--from-byte applies only to log");
	if (action === "log") {
		const fromByte = args.value("from-byte");
		if (fromByte !== undefined && (!/^\d+$/.test(fromByte) || !Number.isSafeInteger(Number(fromByte)))) throw usageError("--from-byte needs a nonnegative integer");
		const data = await command(ctx, session.id, { type: "subagent_messages", subagentId, ...(fromByte !== undefined ? { fromByte: Number(fromByte) } : {}) });
		if (ctx.json) {
			printJson(ctx, data);
			return 0;
		}
		if (!isRecord(data) || !Array.isArray(data.messages)) {
			ctx.out("(no messages)");
			return 0;
		}
		const rows: DisplayMessage[] = data.messages.filter(isRecord).filter(m => typeof m.role === "string").map((message, index) => ({ index, message: message as DisplayMessage["message"] }));
		for (const row of rows) for (const line of rowLines(row, false)) ctx.out(line);
		if (rows.length === 0) ctx.out("(no messages)");
		if (typeof data.nextByte === "number") ctx.out(`(next byte ${data.nextByte})`);
		return 0;
	}
	if (action === "steer") {
		const message = rest.join(" ").trim();
		if (!message) throw usageError("steer needs a message");
		await command(ctx, session.id, { type: "steer_subagent", subagentId, message });
		if (ctx.json) printJson(ctx, { ok: true, subagentId });
		else ctx.out(`steered ${subagentId}`);
		return 0;
	}
	if (action === "cancel") {
		await command(ctx, session.id, { type: "cancel_subagent", subagentId });
		if (ctx.json) printJson(ctx, { ok: true, subagentId });
		else ctx.out(`cancelled ${subagentId}`);
		return 0;
	}
	throw usageError(`unknown subagent action: ${action}`);
}

