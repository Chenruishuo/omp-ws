// REST + WebSocket client for a running omp-ws server, with password login.
// The cookie lives in memory only and is revoked on exit.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../shared/messages.ts";
import { WS_PATH, type ClientCommand, type ServerFrame, type SessionSnapshot, type SessionSummary } from "../shared/protocol.ts";
import { CtlError, MissingSnapshotRoute, errorMessage, redact, registerSecret } from "./errors.ts";

const REST_TIMEOUT_MS = 20_000;
const COMMAND_TIMEOUT_MS = 300_000;

export const DEFAULT_URL = "http://127.0.0.1:6007";

export interface ConnectOptions {
	baseUrl: string;
	stateDir: string;
	env: Record<string, string | undefined>;
}

/** Hosts that must bypass the shell's proxy settings (the omp bash environment sets them). */
export function isLoopbackUrl(url: string): boolean {
	try {
		const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
		return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
	} catch {
		return false;
	}
}

/**
 * fetch() honours HTTP(S)_PROXY/ALL_PROXY from the environment, which would send
 * loopback traffic to a proxy that cannot reach it (the omp bash environment sets
 * those). `proxy: false` is Bun's per-request opt-out. Bun's WebSocket client
 * already ignores the proxy environment (verified against placeholders), so the
 * upgrade needs no equivalent.
 */
function proxyFor(baseUrl: string): false | undefined {
	return isLoopbackUrl(baseUrl) ? false : undefined;
}

export function stateDirFrom(env: Record<string, string | undefined>): string {
	return env.OMP_WS_STATE_DIR ?? join(homedir(), ".omp-ws");
}

/** Reads `KEY=value` lines from `<stateDir>/secrets/server.env` (values may be quoted). */
export async function readServerEnv(stateDir: string): Promise<Record<string, string>> {
	let text: string;
	try {
		text = await readFile(join(stateDir, "secrets", "server.env"), "utf8");
	} catch {
		return {};
	}
	const out: Record<string, string> = Object.create(null);
	// systemd EnvironmentFile values aren't shell expressions: no expansion. Quotes
	// can span physical lines and only a small set of escapes is special inside ".
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const entry = /^[ \t]*([A-Za-z_]\w*)[ \t]*=[ \t]*(.*)$/s.exec(lines[i]!);
		if (!entry) continue;
		let rest = entry[2]!, value = "", keep = 0;
		const quote = rest[0] === '"' || rest[0] === "'" ? rest[0] : undefined;
		if (quote) rest = rest.slice(1);
		let pos = 0;
		while (true) {
			if (pos === rest.length) {
				if (!quote || i + 1 >= lines.length) break;
				value += "\n"; rest = lines[++i]!; pos = 0; continue;
			}
			const ch = rest[pos++]!;
			if (ch === quote) break;
			if (ch === "\\" && quote !== "'") {
				if (pos === rest.length && i + 1 < lines.length) { rest = lines[++i]!; pos = 0; continue; }
				const next = rest[pos];
				if (next !== undefined && (!quote || '"\\`$'.includes(next))) { value += next; pos++; keep = value.length; continue; }
			}
			value += ch;
			if (quote || !" \t\r".includes(ch)) keep = value.length;
		}
		out[entry[1]!] = quote ? value : value.slice(0, keep);
	}
	return out;
}

interface PendingCommand {
	resolve(data: unknown): void;
	reject(err: Error): void;
	timer: ReturnType<typeof setTimeout> | undefined;
}

export class CtlClient {
	readonly baseUrl: string;
	readonly wsUrl: string;
	private cookie: string | null = null;
	private socket: WebSocket | null = null;
	private opening?: Promise<void>;
	private closed = false;
	private readonly pending = new Map<string, PendingCommand>();
	private readonly frameListeners = new Set<(frame: ServerFrame) => void>();
	private readonly closeListeners = new Set<() => void>();
	private readonly lifetime = new AbortController();
	private nextReqId = 1;

	constructor(readonly options: ConnectOptions) {
		const url = URL.parse(options.baseUrl);
		if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new CtlError("--url needs an HTTP(S) server URL without credentials, query or fragment", 2);
		this.baseUrl = url.href.replace(/\/+$/, "");
		this.wsUrl = `${this.baseUrl.replace(/^http/, "ws")}${WS_PATH}`;
	}

	/** GET /api/me, then log in when the server needs a password. */
	async login(): Promise<void> {
		const me = await this.rest("GET", "/api/me").catch((err: unknown) => {
			throw new CtlError(`cannot reach ${this.baseUrl}: ${redact(errorMessage(err))}`);
		});
		if (!isRecord(me) || me.passwordRequired !== true) return;
		if (me.authenticated === true) return;
		const password = await this.password();
		if (!password) {
			throw new CtlError(`a password is required: set OMP_WS_PASSWORD or create ${join(this.options.stateDir, "secrets", "server.env")}`);
		}
		registerSecret(password);
		const res = await this.fetch("/api/login", { method: "POST", body: JSON.stringify({ password }), headers: { "Content-Type": "application/json" } });
		const text = await res.text();
		if (!res.ok) {
			const hint = res.status === 429 ? "too many attempts, wait a minute" : "wrong password";
			throw new CtlError(`login failed (${res.status}): ${hint}`);
		}
		const token = cookieToken(res.headers);
		if (token === null) {
			let parsed: unknown;
			try { parsed = JSON.parse(text); } catch { parsed = undefined; }
			if (isRecord(parsed) && parsed.ok === true) return; // server without a password after all
			throw new CtlError("login succeeded but the server sent no cookie");
		}
		registerSecret(token);
		this.cookie = `omp_ws_auth=${token}`;
		if (this.closed) await this.logout(); // watch stopped while re-authentication was in flight.
	}

	private async password(): Promise<string | undefined> {
		const fromEnv = this.options.env.OMP_WS_PASSWORD;
		if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
		const file = await readServerEnv(this.options.stateDir);
		const value = file.OMP_WS_PASSWORD;
		return value !== undefined && value !== "" ? value : undefined;
	}

	private fetch(path: string, init: RequestInit, timeoutMs = REST_TIMEOUT_MS): Promise<Response> {
		if (this.closed) throw new CtlError("client closed");
		const headers = new Headers(init.headers);
		if (this.cookie !== null) headers.set("Cookie", this.cookie);
		const timeout = AbortSignal.timeout(timeoutMs);
		// Finish receiving an issued login cookie even on shutdown, so it can be revoked.
		const signal = path === "/api/login" ? timeout : AbortSignal.any([timeout, this.lifetime.signal]);
		return fetch(`${this.baseUrl}${path}`, { ...init, headers, redirect: "error", proxy: proxyFor(this.baseUrl), signal });
	}

	private async rest(method: string, path: string, body?: unknown): Promise<unknown> {
		const init: RequestInit = { method };
		if (body !== undefined) {
			init.body = JSON.stringify(body);
			init.headers = { "Content-Type": "application/json" };
		}
		const res = await this.fetch(path, init);
		return await bodyOf(method, path, res);
	}

	async list(): Promise<SessionSummary[]> {
		const data = await this.rest("GET", "/api/sessions");
		if (!Array.isArray(data)) throw new CtlError("unexpected /api/sessions response");
		return data as SessionSummary[];
	}

	/** Snapshot via the read-only route: it never spawns omp. */
	async snapshot(sessionId: string, messages?: number): Promise<SessionSnapshot> {
		const query = messages === undefined ? "" : `?messages=${messages}`;
		const path = `/api/sessions/${encodeURIComponent(sessionId)}/snapshot${query}`;
		const res = await this.fetch(path, { method: "GET" });
		if (res.status === 404) {
			const text = await res.text();
			let parsed: unknown;
			try { parsed = JSON.parse(text); } catch { parsed = undefined; }
			if (isRecord(parsed) && parsed.code === "not_found") throw new CtlError(`unknown session: ${redact(String(parsed.error ?? sessionId))}`, 1);
			// The running server predates this route (its 404 has no `code`).
			throw new MissingSnapshotRoute();
		}
		const data = await bodyOf("GET", path, res);
		if (!isRecord(data) || !isRecord(data.summary)) throw new CtlError("unexpected snapshot response");
		return data as unknown as SessionSnapshot;
	}

	async createSession(body: Record<string, unknown>): Promise<SessionSummary> {
		const data = await this.rest("POST", "/api/sessions", body);
		if (!isRecord(data) || typeof data.id !== "string") throw new CtlError("unexpected session creation response");
		return data as unknown as SessionSummary;
	}

	// -- WebSocket -------------------------------------------------------------

	/** All callers share the same upgrade; none may send on a CONNECTING socket. */
	async connect(): Promise<void> {
		if (this.closed) throw new CtlError("client closed");
		if (this.opening) return this.opening;
		if (this.socket?.readyState === WebSocket.OPEN) return;
		this.opening = this.openSocket();
		try { await this.opening; } finally { this.opening = undefined; }
	}

	private async openSocket(): Promise<void> {
		const headers: Record<string, string> = {};
		if (this.cookie !== null) headers.cookie = this.cookie;
		const BunWebSocket = WebSocket as unknown as new (url: string, options?: { headers?: Record<string, string>; proxy?: string }) => WebSocket;
		const socket = new BunWebSocket(this.wsUrl, { headers });
		this.socket = socket;
		const opened = Promise.withResolvers<void>();
		const errored = Promise.withResolvers<string>();
		socket.addEventListener("open", () => opened.resolve());
		socket.addEventListener("error", () => errored.resolve("websocket error"));
		socket.addEventListener("message", event => this.handleMessage(String(event.data)));
		socket.addEventListener("close", () => {
			errored.resolve("closed");
			if (this.socket === socket) this.socket = null;
			for (const pending of this.pending.values()) {
				clearTimeout(pending.timer);
				pending.reject(new CtlError("connection closed"));
			}
			this.pending.clear();
			for (const listener of this.closeListeners) listener();
		});
		const timeout = setTimeout(() => errored.resolve("timeout"), REST_TIMEOUT_MS);
		const first = await Promise.race([opened.promise.then(() => "open"), errored.promise]);
		clearTimeout(timeout);
		if (first !== "open") {
			this.socket = null;
			socket.close();
			throw new CtlError(`cannot open ${this.wsUrl}${first === "timeout" ? " (timeout)" : ""}`);
		}
	}

	private handleMessage(raw: string): void {
		let parsed: unknown;
		try { parsed = JSON.parse(raw); } catch { return; }
		if (!isRecord(parsed) || typeof parsed.t !== "string") return;
		const frame = parsed as ServerFrame;
		if (frame.t === "cmd_result") {
			const pending = this.pending.get(frame.reqId);
			if (!pending) return;
			this.pending.delete(frame.reqId);
			clearTimeout(pending.timer);
			if (frame.ok) pending.resolve(frame.data);
			else pending.reject(new CtlError(redact(frame.error), 1));
			return;
		}
		for (const listener of this.frameListeners) listener(frame);
	}

	/** Raw server frames (hello, sessions, snapshot, event, pong). */
	onFrame(listener: (frame: ServerFrame) => void): () => void {
		this.frameListeners.add(listener);
		return () => this.frameListeners.delete(listener);
	}

	onClose(listener: () => void): () => void {
		this.closeListeners.add(listener);
		return () => this.closeListeners.delete(listener);
	}

	/** Runs one command on a session over the WS and resolves with its result data. */
	async command(sessionId: string, cmd: ClientCommand, timeoutMs = COMMAND_TIMEOUT_MS): Promise<unknown> {
		await this.connect();
		const socket = this.socket;
		if (!socket) throw new CtlError("not connected");
		const reqId = `ctl-${this.nextReqId++}`;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		this.pending.set(reqId, { resolve, reject, timer: timeoutMs > 0 ? setTimeout(() => {
			this.pending.delete(reqId);
			reject(new CtlError("the server did not answer the command", 3));
		}, timeoutMs) : undefined });
		socket.send(JSON.stringify({ t: "cmd", reqId, sessionId, cmd }));
		return await promise;
	}

	async subscribe(sessionId: string): Promise<void> {
		await this.connect();
		this.socket?.send(JSON.stringify({ t: "subscribe", sessionId }));
	}

	async unsubscribe(sessionId: string): Promise<void> {
		this.socket?.send(JSON.stringify({ t: "unsubscribe", sessionId }));
	}

	close(): void {
		this.closed = true;
		this.lifetime.abort();
		const socket = this.socket;
		this.socket = null;
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(new CtlError("connection closed"));
		}
		this.pending.clear();
		socket?.close();
	}

	/** Best effort: revokes the login cookie so it is not left valid on the server. */
	async logout(): Promise<void> {
		if (this.cookie === null) return;
		const cookie = this.cookie;
		this.cookie = null;
		await fetch(`${this.baseUrl}/api/logout`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, redirect: "error", proxy: proxyFor(this.baseUrl), signal: AbortSignal.timeout(5000) }).catch(() => {});
	}
}

function cookieToken(headers: Headers): string | null {
	const list = headers.getSetCookie?.() ?? [];
	for (const item of list) {
		const match = /^omp_ws_auth=([^;]+)/.exec(item.trim());
		if (match?.[1]) return match[1];
	}
	const single = headers.get("set-cookie");
	const match = single === null ? null : /^omp_ws_auth=([^;]+)/.exec(single.trim());
	return match?.[1] ?? null;
}

async function bodyOf(method: string, path: string, res: Response): Promise<unknown> {
	const text = await res.text();
	let parsed: unknown;
	try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
	if (!res.ok) {
		const message = isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : text.slice(0, 300) || res.statusText;
		throw new CtlError(`${method} ${path} → ${res.status}: ${redact(message)}`);
	}
	return parsed;
}
