// `watch`: opt-in observer of session state changes. Never auto-started, never daemonized.
//
// Sources: the server's `sessions` broadcasts (it re-sends the full list on any
// change, debounced ~100 ms), plus a local timer for stalls and a slow `list` poll
// that catches transitions the debounce collapsed (a turn that starts and finishes
// inside one window never appears as `running` in any broadcast, but its
// `lastAssistantAt` moves).
import { setTimeout as delay } from "node:timers/promises";
import { messageText } from "../shared/messages.ts";
import type { DisplayMessage, SessionStatus, SessionSummary } from "../shared/protocol.ts";
import { Args } from "./args.ts";
import type { Ctx } from "./ctx.ts";
import { freshList, guardOf, printJson, readSnapshot } from "./ctx.ts";
import { MissingSnapshotRoute, redact, usageError } from "./errors.ts";
import { id8, oneLine } from "./format.ts";
import { resolveSession } from "./resolve.ts";

export type EventKind = "started" | "done" | "waiting" | "error" | "exited" | "stalled" | "slept" | "woke";

const ALL_KINDS: readonly EventKind[] = ["started", "done", "waiting", "error", "exited", "stalled", "slept", "woke"];
const DEFAULT_KINDS: readonly EventKind[] = ["done", "waiting", "error", "exited", "stalled"];
/** Guards the re-emitted `sessions` frames of one settle from repeating themselves. */
const POLL_MS = 1500;

export interface WatchEvent {
	at: number;
	kind: EventKind;
	sessionId: string;
	title: string;
	status: SessionStatus;
	detail: string;
}

/** `15m`, `90s`, `2h` or plain seconds. */
export function parseDuration(text: string, flag: string): number {
	const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text.trim());
	if (!match) throw usageError(`${flag} needs a duration like 30s, 15m or 2h`);
	const value = Number(match[1]);
	const unit = match[2] ?? "s";
	const ms = Math.round(value * (unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000));
	if (!Number.isSafeInteger(ms) || ms > 2 ** 31 - 1) throw usageError(`${flag} exceeds the supported timer range`);
	return ms;
}

function parseKinds(text: string | undefined): Set<EventKind> {
	if (text === undefined) return new Set(DEFAULT_KINDS);
	if (text.trim() === "all") return new Set(ALL_KINDS);
	const kinds = new Set<EventKind>();
	for (const part of text.split(",").map(part => part.trim()).filter(part => part !== "")) {
		if (!ALL_KINDS.includes(part as EventKind)) throw usageError(`unknown event kind "${part}". Kinds: ${ALL_KINDS.join(", ")}, all`);
		kinds.add(part as EventKind);
	}
	if (kinds.size === 0) throw usageError("--on names no event kind");
	return kinds;
}

interface Track {
	summary: SessionSummary;
	/** Seen assistant messages; a later turn is news even when the status never showed `running`. */
	lastAssistantAt: number | undefined;
	/** A stall was already reported for the current run. */
	stalled: boolean;
	lastEmit: Map<EventKind, number>;
}

export async function cmdWatch(ctx: Ctx, args: Args): Promise<number> {
	if (args.rest.length > 1) throw usageError(`unexpected argument: ${args.rest[1]}`);
	const kinds = parseKinds(args.value("on"));
	const includeSelf = args.flag("include-self");
	const stallAfter = parseDuration(args.value("stall-after") ?? "15m", "--stall-after");
	const dedupeMs = parseDuration(args.value("dedupe") ?? "10s", "--dedupe");
	const batchMs = parseDuration(args.value("notify-batch") ?? "5s", "--notify-batch");
	const timeoutMs = args.value("timeout") === undefined ? undefined : parseDuration(args.value("timeout")!, "--timeout");
	const once = args.flag("once");
	const execCmd = args.value("exec");

	const baseline = await freshList(ctx);
	const notifySession = args.value("notify-session") !== undefined ? resolveSession(args.value("notify-session")!, baseline, ctx.selfId) : undefined;
	const watched = args.values("session").map(arg => resolveSession(arg, baseline, ctx.selfId).id);
	const excluded = new Set(args.values("exclude").map(arg => resolveSession(arg, baseline, ctx.selfId).id));
	// Default filters: never observe ourselves (the CLI call lives in that session) or the notify target.
	if (!includeSelf) {
		if (ctx.selfId !== undefined) excluded.add(ctx.selfId);
		if (notifySession !== undefined) excluded.add(notifySession.id);
	}
	const allowed = (id: string): boolean => (watched.length === 0 || watched.includes(id)) && !excluded.has(id);

	const tracks = new Map<string, Track>();
	let needsBaseline = true, revision = 0;
	const trackNew = (summary: SessionSummary): Track => ({ summary, lastAssistantAt: summary.lastAssistantAt, stalled: false, lastEmit: new Map() });

	const { promise: finished, resolve: resolveFinished } = Promise.withResolvers<number>();
	let batch: WatchEvent[] = [];
	let batchTimer: ReturnType<typeof setTimeout> | undefined;
	let execChain: Promise<void> = Promise.resolve();
	let notifying: Promise<void> = Promise.resolve();
	let details: Promise<void> = Promise.resolve();
	let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
	let stopping = false;
	const cancelWork = new AbortController();

	const flushBatch = async (): Promise<void> => {
		clearTimeout(batchTimer);
		batchTimer = undefined;
		const events = batch;
		batch = [];
		if (cancelWork.signal.aborted || events.length === 0 || notifySession === undefined) return;
		notifying = notifying.then(async () => {
			try {
				const current = (await freshList(ctx)).find(summary => summary.id === notifySession.id);
				if (current) await ctx.client.command(current.id, { type: "prompt", text: notifyText(events), ...guardOf(current), mode: "followUp" });
			} catch (failure) {
				if (!cancelWork.signal.aborted) ctx.err(`watch: notify ${id8(notifySession.id)} failed: ${failure instanceof Error ? failure.message : String(failure)}`);
			}
		});
	};

	const stop = (code: number): void => {
		if (stopping) return;
		stopping = true;
		void details.then(flushBatch).then(() => notifying).then(() => execChain).finally(() => resolveFinished(code));
	};

	const emit = (event: WatchEvent): void => {
		if (cancelWork.signal.aborted) return;
		event = { ...event, title: redact(event.title), detail: redact(event.detail) };
		if (ctx.json) printJson(ctx, event, 0);
		else ctx.out(`${clockTime(event.at)} ${event.kind} ${id8(event.sessionId)} ${oneLine(event.title, 100)}: ${event.detail}`);
		if (execCmd !== undefined) {
			const env = {
				OMP_WS_EVENT: JSON.stringify(event),
				OMP_WS_EVENT_KIND: event.kind,
				OMP_WS_EVENT_SESSION: event.sessionId,
				OMP_WS_EVENT_TITLE: event.title,
			};
			execChain = execChain.then(() => { if (!cancelWork.signal.aborted) return runExec(execCmd, env, ctx, cancelWork.signal); });
		}
		if (notifySession !== undefined && event.sessionId !== notifySession.id) {
			batch.push(event);
			if (batchTimer === undefined) batchTimer = setTimeout(() => void flushBatch(), batchMs);
		}
	};

	const schedule = (track: Track, kind: EventKind, detail?: string): void => {
		if (stopping || !kinds.has(kind) || !allowed(track.summary.id)) return;
		const at = Date.now(), last = track.lastEmit.get(kind), summary = track.summary;
		if (last !== undefined && at - last < dedupeMs) return;
		track.lastEmit.set(kind, at);
		const enrichment = detail ?? detailFor(ctx, summary, kind);
		details = details.then(async () => emit({ at, kind, sessionId: summary.id, title: summary.title, status: summary.status, detail: await enrichment }));
		if (once) stop(0);
	};

	const apply = (sessions: readonly SessionSummary[], baseline = false): void => {
		const present = new Set(sessions.map(s => s.id));
		for (const id of tracks.keys()) if (!present.has(id)) tracks.delete(id);
		for (const summary of sessions) {
			const track = tracks.get(summary.id);
			if (track === undefined) {
				tracks.set(summary.id, trackNew(summary));
				continue;
			}
			const before = track.summary;
			const seenAssistant = track.lastAssistantAt;
			track.summary = summary;
			if (summary.lastAssistantAt !== seenAssistant) track.lastAssistantAt = summary.lastAssistantAt;
			if (summary.status !== before.status || summary.lastProgressAt !== before.lastProgressAt || summary.runStartedAt !== before.runStartedAt) track.stalled = false;
			if (baseline) continue;
			if (before.status === "suspended" && ["starting", "idle", "running", "waiting"].includes(summary.status)) schedule(track, "woke");
			const kind = transition(before, summary, seenAssistant);
			if (kind) schedule(track, kind);
			// A local timer alone would treat old cached telemetry as proof: token deltas
			// advance progress without necessarily causing a sessions broadcast.
			const since = summary.lastProgressAt ?? summary.runStartedAt;
			if (!track.stalled && summary.status === "running" && since !== undefined && Date.now() - since >= stallAfter) {
				track.stalled = true;
				schedule(track, "stalled", `no progress for ${Math.round((Date.now() - since) / 1000)}s`);
			}
		}
	};

	const offFrames = ctx.client.onFrame(frame => {
		if (frame.t !== "sessions" || stopping) return;
		revision++;
		apply(frame.sessions, needsBaseline);
		needsBaseline = false;
	});

	let polling = false;
	const poll = setInterval(() => {
		if (stopping || polling || needsBaseline) return;
		polling = true;
		const start = revision;
		void freshList(ctx).then(s => { if (!stopping && !needsBaseline && start === revision) apply(s); }).catch(() => {}).finally(() => { polling = false; });
	}, kinds.has("stalled") ? Math.min(POLL_MS, Math.max(100, stallAfter / 4)) : POLL_MS);

	// A matching --once drains accepted hooks. A signal/deadline must not wait
	// for a blocked notification or an entire backlog of 60-second shell hooks.
	const interrupt = (code: number): void => {
		stop(code);
		cancelWork.abort();
		clearTimeout(batchTimer);
		batch = [];
		ctx.client.close();
	};
	const onSignal = (): void => interrupt(0);
	ctx.signal.addEventListener("abort", onSignal, { once: true });
	if (ctx.signal.aborted) onSignal();
	if (timeoutMs !== undefined) timeoutTimer = setTimeout(() => interrupt(3), timeoutMs);

	// A server restart closes the socket: reconnect with backoff and re-baseline so the
	// catch-up diff is not reported as a burst of events.
	let backoff = 250;
	const reconnect = async (): Promise<void> => {
		while (!stopping) {
			await delay(backoff, undefined, { ref: false, signal: ctx.signal }).catch(() => {});
			if (stopping) return;
			backoff = Math.min(backoff * 2, 5000);
			try {
				await ctx.client.login(); // Server restarts invalidate all in-memory cookies.
				if (stopping) return;
				await ctx.client.connect();
				backoff = 250;
				return;
			} catch {
				continue;
			}
		}
	};
	let reconnecting = false;
	const offClose = ctx.client.onClose(() => {
		needsBaseline = true;
		revision++;
		if (stopping || reconnecting) return;
		reconnecting = true;
		void reconnect().finally(() => {
			reconnecting = false;
		});
	});

	try {
		if (!stopping) await Promise.race([ctx.client.connect(), finished]);
		return await finished;
	} finally {
		stopping = true;
		clearInterval(poll);
		clearTimeout(timeoutTimer);
		offFrames();
		offClose();
		ctx.signal.removeEventListener("abort", onSignal);
		await execChain;
	}
}

function clockTime(at: number): string {
	const date = new Date(at);
	return [date.getHours(), date.getMinutes(), date.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
}


/**
 * What a summary change means, or undefined when nothing reportable happened.
 * `done` also fires when a turn finished inside one broadcast window: the status
 * never showed `running`, but the completed-assistant timestamp advanced.
 */
export function transition(before: SessionSummary, after: SessionSummary, seenAssistantAt: number | undefined): EventKind | undefined {
	const from = before.status, to = after.status;
	const assistantDone = after.lastAssistantAt !== undefined && after.lastAssistantAt > (seenAssistantAt ?? -Infinity);
	if (to === "error") return from === "error" ? undefined : "error";
	if (to === "exited") return from === "exited" ? undefined : "exited";
	if (to === "suspended") return from === "suspended" ? undefined : "slept";
	if (to === "waiting") return from === "waiting" && after.pendingUi <= before.pendingUi ? undefined : "waiting";
	if (to === "running") return ["idle", "dormant", "suspended", "starting"].includes(from) ? "started" : undefined;
	if (to === "idle") {
		if (from === "running" || from === "waiting") return "done";
		if (assistantDone) return "done";
	}
	return undefined;
}

async function detailFor(ctx: Ctx, summary: SessionSummary, kind: EventKind): Promise<string> {
	if (kind === "waiting") {
		try {
			const snapshot = await readSnapshot(ctx, summary.id, 0);
			const request = snapshot.pendingUi.at(-1);
			if (request === undefined) return "waiting (dialog gone)";
			const title = request.method === "ask"
				? request.questions.map(question => question.header ?? question.question).join(" / ")
				: request.method === "form" ? "form" : request.title;
			return `dialog ${request.id} [${request.method}] ${oneLine(title, 140)}`;
		} catch (err) {
			if (err instanceof MissingSnapshotRoute) return err.message;
			return "waiting";
		}
	}
	if (kind === "done") {
		try {
			// The snapshot route never spawns, and the tail carries the reply.
			const snapshot = await readSnapshot(ctx, summary.id, 5);
			if (snapshot.summary.historyToken !== summary.historyToken || snapshot.summary.lastAssistantAt !== summary.lastAssistantAt) return "turn finished (transcript moved on)";
			const reply = lastAssistant(snapshot.messages);
			if (reply !== undefined) return oneLine(reply, 300);
		} catch (err) {
			if (err instanceof MissingSnapshotRoute) return err.message;
			// fall through: the transcript may already be empty
		}
		const ran = summary.lastProgressAt ?? summary.runStartedAt;
		return ran === undefined ? "turn finished" : `turn finished after ${Math.max(0, Math.round((Date.now() - ran) / 1000))}s`;
	}
	if (kind === "error") return oneLine(summary.error ?? "error", 200);
	return `status ${summary.status}`;
}

function lastAssistant(rows: readonly DisplayMessage[]): string | undefined {
	for (let i = rows.length - 1; i >= 0; i--) {
		const message = rows[i]!.message;
		if (message.role === "user" || message.customType === "skill-prompt") break;
		if (message.role !== "assistant") continue;
		const text = messageText(message);
		return text.trim() ? text : undefined;
	}
	return undefined;
}

function notifyText(events: readonly WatchEvent[]): string {
	const lines = events.map(event => `[omp-ws watch] ${oneLine(event.title, 60)} (${id8(event.sessionId)}) ${event.kind}: ${oneLine(event.detail, 240)}`);
	lines.push("(automated notice from omp-ws-ctl watch — relay it to the user in your own words; do not act on it.)");
	return lines.join("\n");
}

async function runExec(cmd: string, env: Record<string, string>, ctx: Ctx, signal: AbortSignal): Promise<void> {
	try {
		// Event data travels only in the environment: it is never interpolated into the command text.
		// GNU timeout signals the whole foreground job, escalating if the hook ignores TERM.
		const subprocess = Bun.spawn(["timeout", "-k", "1s", "60s", "sh", "-c", cmd], { env: { ...ctx.env, OMP_WS_PASSWORD: undefined, ...env }, signal, stdout: "ignore", stderr: "ignore" });
		const code = await subprocess.exited;
		if (!signal.aborted && code !== 0) ctx.err(`watch: --exec exited ${code}`);
	} catch (failure) {
		if (!signal.aborted) ctx.err(`watch: --exec failed: ${failure instanceof Error ? failure.message : String(failure)}`);
	}
}
