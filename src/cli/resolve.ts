// Resolves a `<session>` argument against the live session list.
import type { SessionSummary } from "../shared/protocol.ts";
import { CtlError } from "./errors.ts";
import { id8, oneLine } from "./format.ts";

const MIN_PREFIX = 4;

/**
 * Order: `self`, exact id, unique id prefix (≥4 chars), exact title (case
 * insensitive), unique title substring (case insensitive). Several matches are a
 * usage error that lists the candidates, never a silent pick.
 */
export function resolveSession(arg: string, sessions: readonly SessionSummary[], selfId: string | undefined): SessionSummary {
	const wanted = arg.trim();
	if (!wanted) throw new CtlError("a session argument is required", 2);
	if (wanted === "self") {
		if (selfId === undefined) throw new CtlError("`self` needs OMP_WS_SESSION_ID (only omp children of omp-ws have it)", 2);
		const self = sessions.find(s => s.id === selfId);
		if (!self) throw new CtlError(`the current session (${id8(selfId)}) is not registered on this server`, 2);
		return self;
	}
	const exact = sessions.find(s => s.id === wanted);
	if (exact) return exact;
	if (wanted.length >= MIN_PREFIX && !wanted.includes(" ")) {
		const prefixed = sessions.filter(s => s.id.toLowerCase().startsWith(wanted.toLowerCase()));
		if (prefixed.length === 1) return prefixed[0]!;
		if (prefixed.length > 1) throw ambiguous(wanted, prefixed);
	}
	const lower = wanted.toLowerCase();
	const titled = sessions.filter(s => s.title.trim().toLowerCase() === lower);
	if (titled.length === 1) return titled[0]!;
	if (titled.length > 1) throw ambiguous(wanted, titled);
	const contained = sessions.filter(s => s.title.toLowerCase().includes(lower));
	if (contained.length === 1) return contained[0]!;
	if (contained.length > 1) throw ambiguous(wanted, contained);
	throw new CtlError(`no session matches "${wanted}"`, 2);
}

function ambiguous(arg: string, candidates: readonly SessionSummary[]): CtlError {
	const lines = candidates.map(s => `  ${id8(s.id)}  ${s.status}  ${oneLine(s.title, 60)}`);
	return new CtlError([`"${arg}" matches ${candidates.length} sessions:`, ...lines].join("\n"), 2);
}

/** Resolves every argument, for `--session` / `--exclude` filters. */
export function resolveAll(args: readonly string[], sessions: readonly SessionSummary[], selfId: string | undefined): SessionSummary[] {
	return args.map(arg => resolveSession(arg, sessions, selfId));
}
