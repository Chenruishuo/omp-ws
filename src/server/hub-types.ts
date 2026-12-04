// In-process API of the session hub. The WebSocket layer and the Feishu bridge
// are both consumers of this interface; neither talks to omp directly.
import type { ClientCommand, SessionEvent, SessionSnapshot, SessionSummary, CreateSessionRequest } from "../shared/protocol.ts";

export type Unsubscribe = () => void;

export interface SessionHandle {
	readonly id: string;
	summary(): SessionSummary;
	/**
	 * Current snapshot. Spawns the omp process first when the session is dormant or
	 * exited, and resolves once its history is loaded.
	 */
	snapshot(): Promise<SessionSnapshot>;
	/** Synchronous cached view. Does not spawn; subscribe in the same JS turn to avoid a handover gap. */
	currentSnapshot(): SessionSnapshot;
	/** Live events for this session (see SessionEvent). Does not spawn the process. */
	subscribe(listener: (event: SessionEvent) => void): Unsubscribe;
	/**
	 * Runs a command (spawning the process if needed). Resolves with the command's
	 * result data; rejects with a WorkspaceError on failure.
	 */
	command(cmd: ClientCommand, origin?: CommandOrigin): Promise<unknown>;
}

/** Who issued a command; workspace commands (e.g. `/link`) may behave differently per origin. */
export type CommandOrigin = { kind: "web" } | { kind: "feishu"; chatId: string; userId?: string };

/**
 * A workspace slash command intercepted before input reaches omp (e.g. `/link`).
 * `args` is the text after the command name, trimmed. The returned string is shown
 * to the issuer as an info notice; throw a WorkspaceError for a failure.
 */
export type WorkspaceCommandHandler = (session: SessionHandle, args: string, origin: CommandOrigin) => Promise<string>;

export interface SessionHub {
	list(): SessionSummary[];
	get(id: string): SessionHandle | undefined;
	create(request: CreateSessionRequest): Promise<SessionHandle>;
	/** Stops the omp process (if any) and forgets the session. The omp transcript stays on disk. */
	close(id: string): Promise<void>;
	/** Fires with the full list whenever any summary changes (debounced ~100 ms). */
	onSessionsChanged(listener: (sessions: SessionSummary[]) => void): Unsubscribe;
	registerCommand(name: string, handler: WorkspaceCommandHandler): void;
	/** Marks a session as linked/unlinked to Feishu (reflected in SessionSummary.feishuLinked). */
	setFeishuLinked(id: string, linked: boolean): void;
	/** Absolute public base URL when known (e.g. for deep links in Feishu cards), else undefined. */
	publicUrl(): string | undefined;
}

export class WorkspaceError extends Error {
	constructor(
		message: string,
		readonly code?: string,
	) {
		super(message);
		this.name = "WorkspaceError";
	}
}
