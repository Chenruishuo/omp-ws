// Hub: session registry + persistence (state.json) + workspace commands + presets.
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import YAML from "yaml";
import { isRecord } from "../shared/messages.ts";
import type { CreateSessionRequest, OmpSessionInfo, PresetsResponse, SessionSummary } from "../shared/protocol.ts";
import { WorkspaceError, type CommandOrigin, type SessionHandle, type SessionHub, type Unsubscribe, type WorkspaceCommandHandler } from "./hub-types.ts";
import { CanvasManager } from "./canvas.ts";
import type { LogFn } from "./rpc-client.ts";
import { WorkspaceSession, type SessionRecord } from "./session.ts";
import { OmpSessionStore } from "./omp-sessions.ts";
import { expandHome } from "./paths.ts";

const PERSIST_DEBOUNCE_MS = 500;
const SESSIONS_CHANGED_DEBOUNCE_MS = 100;
const RECENT_CWDS_LIMIT = 10;

export interface HubOptions {
	stateDir: string;
	/** omp executable (default `omp`). */
	ompPath?: string;
	/** Absolute public base URL, e.g. for Feishu deep links. */
	publicUrl?: string;
	/** omp config for presets; default `~/.omp/agent/config.yml` (injectable for tests). */
	configPath?: string;
	/** omp session store for recent-cwd suggestions; default `~/.omp/agent/sessions` (injectable for tests). */
	sessionStoreRoot?: string;
	/** Extra environment for every omp child, e.g. how tools reach this server (`OMP_WS_URL`). */
	childEnv?: Record<string, string>;
	log?: LogFn;
}

function canvasTokenNew(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return Buffer.from(bytes).toString("base64url");
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function parseSessionRecord(value: unknown): SessionRecord | null {
	if (!isRecord(value)) return null;
	const { id, ompSessionId, cwd, createdAt, lastActivityAt, canvasToken } = value;
	if (typeof id !== "string" || !SESSION_ID.test(id) || typeof cwd !== "string") return null;
	const record: SessionRecord = {
		id,
		ompSessionId: typeof ompSessionId === "string" ? ompSessionId : id,
		cwd,
		createdAt: typeof createdAt === "number" ? createdAt : Date.now(),
		lastActivityAt: typeof lastActivityAt === "number" ? lastActivityAt : Date.now(),
		canvasToken: typeof canvasToken === "string" && canvasToken.length > 0 ? canvasToken : canvasTokenNew(),
	};
	if (typeof value.preset === "string") record.preset = value.preset;
	if (typeof value.model === "string") record.model = value.model;
	if (typeof value.thinkingLevel === "string") record.thinkingLevel = value.thinkingLevel;
	if (typeof value.name === "string") record.name = value.name;
	if (value.launchPending === true) record.launchPending = true;
	if (value.unwritten === true) record.unwritten = true;
	if (typeof value.movingTo === "string") record.movingTo = value.movingTo;
	if (value.suspended === true) record.suspended = true;
	if (value.folded === true) record.folded = true;
	if (value.identityUnconfirmed === true) record.identityUnconfirmed = true;
	if (value.historyPending === true || value.branchHistoryPending === true) record.historyPending = true;
	if (typeof value.lastAssistantAt === "number") record.lastAssistantAt = value.lastAssistantAt;
	if (Array.isArray(value.hiddenBtw)) {
		const hidden = value.hiddenBtw.filter((id): id is string => typeof id === "string" && id.length > 0);
		if (hidden.length) record.hiddenBtw = hidden;
	}
	if (isRecord(value.canvas) && typeof value.canvas.version === "number") {
		record.canvas = {
			version: value.canvas.version,
			...(typeof value.canvas.title === "string" ? { title: value.canvas.title } : {}),
			...(typeof value.canvas.path === "string" ? { path: value.canvas.path } : {}),
		};
	}
	return record;
}

export class Hub implements SessionHub {
	readonly stateDir: string;
	readonly canvas: CanvasManager;

	private readonly ompPath: string;
	private readonly publicBaseUrl: string | undefined;
	private readonly configPath: string;
	private readonly sessionStore: OmpSessionStore;
	private readonly log: LogFn;
	private readonly childEnv: Record<string, string> | undefined;

	private readonly sessions = new Map<string, WorkspaceSession>();
	private readonly commands = new Map<string, WorkspaceCommandHandler>();
	private readonly changeListeners = new Set<(sessions: SessionSummary[]) => void>();
	private readonly dirtySummaries = new Set<string>();

	private persistTimer: Timer | undefined;
	private changedTimer: Timer | undefined;
	private persistChain: Promise<void> = Promise.resolve();
	private stopped = false;

	private constructor(options: HubOptions) {
		this.stateDir = options.stateDir;
		this.ompPath = options.ompPath ?? "omp";
		this.publicBaseUrl = options.publicUrl;
		this.configPath = options.configPath ?? join(homedir(), ".omp", "agent", "config.yml");
		this.sessionStore = new OmpSessionStore(options.sessionStoreRoot, this.ompPath, options.childEnv);
		this.log = options.log ?? (() => {});
		this.childEnv = options.childEnv;
		this.canvas = new CanvasManager(this.stateDir);
	}

	/** Creates the hub and restores persisted sessions as dormant. */
	static async load(options: HubOptions): Promise<Hub> {
		const hub = new Hub(options);
		await mkdir(hub.stateDir, { recursive: true, mode: 0o700 });
		await mkdir(join(hub.stateDir, "canvas"), { recursive: true, mode: 0o700 });
		await rm(join(hub.stateDir, "scratch"), { recursive: true, force: true }).catch(() => {});
		const file = Bun.file(join(hub.stateDir, "state.json"));
		if (await file.exists()) {
			let data: unknown;
			try { data = JSON.parse(await file.text()); }
			catch { throw new Error("Cannot read state.json; restore or repair it before restarting"); }
			if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.sessions)) throw new Error("Unsupported or invalid state.json");
			for (const raw of data.sessions) {
				const record = parseSessionRecord(raw);
				if (!record || hub.sessions.has(record.id)) throw new Error("Invalid or duplicate session in state.json");
				if (record.movingTo) {
					// Crash between the native transfer and the registry commit: trust the on-disk header.
					const saved = (await hub.sessionStore.sessions()).find(s => s.id === record.ompSessionId);
					if (saved?.cwd === record.movingTo) record.cwd = saved.cwd;
					delete record.movingTo;
				}
				hub.sessions.set(record.id, hub.buildSession(record, record.launchPending === true));
			}
		}
		return hub;
	}

	// -- SessionHub -----------------------------------------------------------

	list(): SessionSummary[] {
		return [...this.sessions.values()].map(session => session.summary()).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
	}

	get(id: string): WorkspaceSession | undefined {
		return this.sessions.get(id);
	}

	async create(request: CreateSessionRequest): Promise<SessionHandle> {
		const ephemeral = request.ephemeral === true;
		if (ephemeral && request.resumeSessionId) {
			throw new WorkspaceError("Cannot resume an existing session as ephemeral", "bad_request");
		}
		let cwd: string;
		let id: string;
		let ompSessionId: string;
		if (ephemeral && (!request.cwd || !request.cwd.trim())) {
			id = randomUUID();
			ompSessionId = id;
			cwd = join(this.stateDir, "scratch", id);
			await mkdir(cwd, { recursive: true, mode: 0o700 });
		} else {
			if (typeof request.cwd !== "string" || !request.cwd) {
				throw new WorkspaceError("cwd must be an absolute path", "bad_request");
			}
			const rawCwd = expandHome(request.cwd);
			const trimmedCwd = expandHome(request.cwd.trim());
			cwd = rawCwd;
			if (!cwd.startsWith("/")) cwd = trimmedCwd;
			if (!cwd.startsWith("/")) throw new WorkspaceError("cwd must be an absolute path", "bad_request");
			let st = await stat(cwd).catch(() => null);
			if (!st?.isDirectory() && cwd !== trimmedCwd && trimmedCwd.startsWith("/")) {
				const trimmedStat = await stat(trimmedCwd).catch(() => null);
				if (trimmedStat?.isDirectory()) {
					cwd = trimmedCwd;
					st = trimmedStat;
				}
			}
			if (request.resumeSessionId && SESSION_ID.test(request.resumeSessionId)) {
				// omp adopts an existing project's recorded cwd even for an id pasted from another project.
				const stored = (await this.sessionStore.sessions()).find(s => s.id === request.resumeSessionId);
				if (stored && stored.cwd !== cwd) {
					const storedStat = await stat(stored.cwd).catch(() => null);
					if (storedStat?.isDirectory()) {
						cwd = stored.cwd;
						st = storedStat;
					}
				}
			}
			if (!st?.isDirectory()) throw new WorkspaceError(`Not a directory: ${cwd}`, "bad_request");
			ompSessionId = request.resumeSessionId ?? randomUUID();
			if (!SESSION_ID.test(ompSessionId)) throw new WorkspaceError("Session ID must be a lowercase UUID", "bad_request");
			if ([...this.sessions.values()].some(s => !s.record.identityUnconfirmed && s.record.ompSessionId === ompSessionId)) {
				throw new WorkspaceError(`Session ${ompSessionId} is already registered`, "conflict");
			}
			// Legacy registrations and native session switches can leave an unrelated workspace at this URL.
			id = this.sessions.has(ompSessionId) ? randomUUID() : ompSessionId;
		}
		const now = Date.now();
		const record: SessionRecord = {
			id,
			ompSessionId,
			cwd,
			createdAt: now,
			lastActivityAt: now,
			canvasToken: canvasTokenNew(),
			launchPending: true,
			...(!request.resumeSessionId ? { unwritten: true as const } : {}),
			...(ephemeral ? { ephemeral: true as const } : {}),
		};
		if (request.preset !== undefined) record.preset = request.preset;
		if (request.model !== undefined) record.model = request.model;
		if (request.thinkingLevel !== undefined) record.thinkingLevel = request.thinkingLevel;
		if (request.name !== undefined && request.name !== "") record.name = request.name;
		const session = this.buildSession(record, true);
		this.sessions.set(id, session);
		this.notifyChanged();
		return session;
	}

	async close(id: string): Promise<void> {
		const session = this.sessions.get(id);
		if (!session) return;
		if (session.record.movingTo) throw new WorkspaceError("Wait for the directory move to finish before removing this session.", "session_busy");
		this.sessions.delete(id);
		this.notifyChanged();
		await session.close();
		await rm(join(this.stateDir, "uploads", id), { recursive: true, force: true }).catch(() => {});
		if (session.record.ephemeral) {
			await rm(join(this.stateDir, "scratch", id), { recursive: true, force: true }).catch(() => {});
		}
	}

	onSessionsChanged(listener: (sessions: SessionSummary[]) => void): Unsubscribe {
		this.changeListeners.add(listener);
		return () => this.changeListeners.delete(listener);
	}

	registerCommand(name: string, handler: WorkspaceCommandHandler): void {
		this.commands.set(name.replace(/^\//, "").toLowerCase(), handler);
	}

	setFeishuLinked(id: string, linked: boolean): void {
		this.sessions.get(id)?.setFeishuLinked(linked);
	}

	publicUrl(): string | undefined {
		return this.publicBaseUrl;
	}

	// -- workspace commands ---------------------------------------------------

	/** Lookup used by sessions when intercepting `/...` prompt text. */
	resolveCommand(name: string): WorkspaceCommandHandler | undefined {
		const key = name.toLowerCase();
		const handler = this.commands.get(key);
		if (handler) return handler;
		if (key === "link" || key === "unlink") {
			const stateDir = this.stateDir;
			return async (_session: SessionHandle, _args: string, _origin: CommandOrigin) =>
				`The Feishu bridge is not configured. Create ${join(stateDir, "secrets", "feishu.env")} with FEISHU_APP_ID and FEISHU_APP_SECRET (mode 600), then restart omp-ws.`;
		}
		return undefined;
	}

	// -- presets ---------------------------------------------------------------

	async presets(): Promise<PresetsResponse> {
		const response: PresetsResponse = { presets: [], recentCwds: await this.recentCwds(), home: homedir() };
		const file = Bun.file(this.configPath);
		if (!(await file.exists())) return response;
		let config: unknown;
		try {
			config = YAML.parse(await file.text());
		} catch (err) {
			this.log("warn", `Failed to parse ${this.configPath}: ${err instanceof Error ? err.message : String(err)}`);
			return response;
		}
		if (!isRecord(config)) return response;
		if (isRecord(config.modelRoles) && typeof config.modelRoles.default === "string") {
			response.defaultModel = config.modelRoles.default;
		}
		if (isRecord(config.modelPresets)) {
			for (const [name, preset] of Object.entries(config.modelPresets)) {
				const entry: PresetsResponse["presets"][number] = { name };
				if (isRecord(preset)) {
					if (isRecord(preset.modelRoles) && typeof preset.modelRoles.default === "string") {
						entry.defaultModel = preset.modelRoles.default;
					}
					if (typeof preset.defaultThinkingLevel === "string") entry.thinkingLevel = preset.defaultThinkingLevel;
				}
				response.presets.push(entry);
			}
		}
		return response;
	}

	async resumableSessions(): Promise<OmpSessionInfo[]> {
		const past = await this.sessionStore.list();
		const adopted = new Set([...this.sessions.values()].filter(s => !s.record.identityUnconfirmed).map(s => s.record.ompSessionId));
		return past.filter(s => !adopted.has(s.id));
	}

	/** Workspace sessions' cwds first, then recent terminal omp sessions' cwds. */
	async recentCwds(): Promise<string[]> {
		const seen = new Set<string>();
		// An already full registry list doesn't need the terminal store at all.
		const ordered = [...this.sessions.values()].sort((a, b) => b.record.lastActivityAt - a.record.lastActivityAt);
		for (const { record } of ordered) {
			seen.add(record.cwd);
			if (seen.size === RECENT_CWDS_LIMIT) return [...seen];
		}
		for (const session of await this.sessionStore.sessions().catch(() => [])) {
			seen.add(session.cwd);
			if (seen.size === RECENT_CWDS_LIMIT) break;
		}
		return [...seen];
	}

	// -- lifecycle --------------------------------------------------------------

	/** Graceful shutdown: close every omp child, flush state.json. */
	async stop(): Promise<void> {
		this.stopped = true;
		clearTimeout(this.changedTimer);
		clearTimeout(this.persistTimer);
		const ephemerals = [...this.sessions.values()].filter(session => session.record.ephemeral);
		await Promise.allSettled([...this.sessions.values()].map(session => session.close()));
		this.canvas.dispose();
		await Promise.allSettled([
			rm(join(this.stateDir, "scratch"), { recursive: true, force: true }),
			...ephemerals.map(session => rm(join(this.stateDir, "uploads", session.id), { recursive: true, force: true })),
		]);
		await this.persistChain;
		await this.persistNow();
	}

	// -- internals --------------------------------------------------------------

	private buildSession(record: SessionRecord, fresh: boolean): WorkspaceSession {
		return new WorkspaceSession(record, fresh, {
			ompPath: this.ompPath,
			store: this.sessionStore,
			canvas: this.canvas,
			resolveWorkspaceCommand: name => this.resolveCommand(name),
			notifyChanged: () => { this.dirtySummaries.add(record.id); this.notifyChanged(); },
			flushPersist: strict => this.flushPersist(strict),
			log: this.log,
			...(this.childEnv ? { env: this.childEnv } : {}),
		});
	}

	private notifyChanged(): void {
		this.schedulePersist();
		if (this.changedTimer !== undefined || this.stopped) return;
		this.changedTimer = setTimeout(() => {
			this.changedTimer = undefined;
			const sessions = this.list();
			for (const summary of sessions) if (this.dirtySummaries.has(summary.id)) this.sessions.get(summary.id)?.publishSummary(summary);
			this.dirtySummaries.clear();
			for (const listener of this.changeListeners) {
				try {
					listener(sessions);
				} catch (err) {
					this.log("error", `sessions listener failed: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
		}, SESSIONS_CHANGED_DEBOUNCE_MS);
		this.changedTimer.unref?.();
	}

	private schedulePersist(): void {
		if (this.persistTimer !== undefined || this.stopped) return;
		this.persistTimer = setTimeout(() => {
			this.persistTimer = undefined;
			this.persistChain = this.persistChain.then(() => this.persistNow());
		}, PERSIST_DEBOUNCE_MS);
		this.persistTimer.unref?.();
	}

	private flushPersist(strict = false): Promise<void> {
		if (this.persistTimer !== undefined) {
			clearTimeout(this.persistTimer);
			this.persistTimer = undefined;
		}
		const run = this.persistChain.then(() => this.persistNow(strict));
		this.persistChain = run.catch(() => {}); // A failed explicit flush must not block later writes.
		return run;
	}
	private async persistNow(strict = false): Promise<void> {
		const payload = {
			version: 1,
			sessions: [...this.sessions.values()].filter(session => !session.record.ephemeral).map(session => session.record),
		};
		const path = join(this.stateDir, "state.json");
		const tmp = `${path}.tmp-${process.pid}`;
		try {
			await writeFile(tmp, `${JSON.stringify(payload, null, "\t")}\n`, { mode: 0o600 });
			await rename(tmp, path);
		} catch (err) {
			this.log("error", `Failed to write state.json: ${err instanceof Error ? err.message : String(err)}`);
			if (strict) throw err;
		}
	}
}
