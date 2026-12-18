// Bun.serve: REST routes, static SPA, `/ws` WebSocket hub, `/canvas/<token>/`.
import { stat } from "node:fs/promises";
import { join, normalize } from "node:path";
import { isRecord } from "../shared/messages.ts";
import { MAX_UPLOAD_BYTES, MAX_WS_COMMAND_BYTES, WS_PATH, type ClientFrame, type CreateSessionRequest, type DisplayMessage, type ServerFrame } from "../shared/protocol.ts";
import { WorkspaceError } from "./hub-types.ts";
import type { Auth } from "./auth.ts";
import { handleFsDirs, handleFsList, handleFsMkdir, handleFsPreview, handleFsRaw, handleFsRead, handleFsSearch, handleGitDiff, handleGitStatus, handleSessionUpload } from "./fs-api.ts";
import { DocumentPreviews } from "./preview.ts";
import type { Hub } from "./hub.ts";
import { wireEvent, wireRows, wireSnapshot } from "./wire.ts";
import type { LogFn } from "./rpc-client.ts";

export interface HttpServerOptions {
	hub: Hub;
	auth: Auth;
	hostname: string;
	port: number;
	version: string;
	/** Static SPA root; default `dist/web` under the repo root. */
	distDir?: string;
	log?: LogFn;
}

export interface HttpServer {
	server: Bun.Server<WsData>;
	url: string;
	port: number;
	stop(): Promise<void>;
}

interface WsData {
	subs: Map<string, () => void>;
	authToken: string | null;
}

/** Frames below this are mostly streaming deltas, where deflate costs more than it saves. */
const COMPRESS_MIN_CHARS = 1024;

const NOT_BUILT_PAGE = `<!doctype html><meta charset="utf-8"><title>omp-ws</title><body style="font-family:system-ui;padding:2rem"><h1>omp-ws</h1><p>The web UI is not built. Run <code>bun run build:web</code>, then reload.</p></body>`;

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function errorJson(message: string, status: number, code?: string): Response {
	return json(code !== undefined ? { error: message, code } : { error: message }, status);
}

function statusForWorkspaceError(err: WorkspaceError): number {
	switch (err.code) {
		case "conflict":
			return 409;
		case "bad_request":
			return 400;
		case "not_found":
			return 404;
		default:
			return 500;
	}
}

/** Gzip is opt-in; an explicit gzip;q=0 wins over a wildcard. */
function acceptsGzip(header: string | null): boolean {
	let gzip: number | undefined, wildcard = 0, identity = 0;
	for (const part of header?.toLowerCase().split(",") ?? []) {
		const [coding, parameter] = part.trim().split(/\s*;\s*/, 2);
		if (coding !== "gzip" && coding !== "*" && coding !== "identity") continue;
		const quality = parameter === undefined ? 1 : /^q\s*=\s*(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(parameter) ? Number(parameter.split("=")[1]) : 0;
		if (coding === "gzip") gzip = quality;
		else if (coding === "identity") identity = quality;
		else wildcard = quality;
	}
	const selected = gzip ?? wildcard;
	return selected > 0 && selected >= identity;
}

export function startHttpServer(options: HttpServerOptions): HttpServer {
	const { hub, auth } = options;
	const log: LogFn = options.log ?? (() => {});
	const distDir = options.distDir ?? join(import.meta.dir, "..", "..", "dist", "web");
	const sockets = new Set<Bun.ServerWebSocket<WsData>>();
	const previews = new DocumentPreviews(join(hub.stateDir, "previews"));

	const unsubscribeHub = hub.onSessionsChanged(sessions => {
		const frame: ServerFrame = { t: "sessions", sessions };
		const text = JSON.stringify(frame);
		for (const ws of sockets) ws.send(text, text.length >= COMPRESS_MIN_CHARS);
	});

	const send = (ws: Bun.ServerWebSocket<WsData>, frame: ServerFrame): void => {
		const text = JSON.stringify(frame);
		ws.send(text, text.length >= COMPRESS_MIN_CHARS);
	};

	const subscribeSession = (ws: Bun.ServerWebSocket<WsData>, sessionId: string): void => {
		const wasSubscribed = ws.data.subs.has(sessionId);
		ws.data.subs.get(sessionId)?.(); // a second subscribe explicitly requests a fresh snapshot
		const handle = hub.get(sessionId);
		if (!handle) {
			send(ws, { t: "event", sessionId, event: { kind: "notice", level: "error", message: `Unknown session: ${sessionId}` } });
			return;
		}
		let live = false;
		let publishedFinal = false;
		let notifiedError = false;
		const publish = () => {
			if (ws.data.subs.get(sessionId) !== unsub) return;
			const snap = handle.currentSnapshot();
			if (["idle", "waiting", "running"].includes(snap.summary.status)) publishedFinal = true;
			send(ws, { t: "snapshot", sessionId, snapshot: wireSnapshot(snap) });
			live = true;
		};
		const unsub = handle.subscribe(event => {
			if (event.kind === "notice" && event.level === "error") notifiedError = true;
			if (!live) {
				if (event.kind === "ui_pending" && event.pendingUi.length) publish();
				else if (event.kind === "notice" || (event.kind === "omp" && event.frame.type === "extension_ui_request")) {
					publish();
					send(ws, { t: "event", sessionId, event: wireEvent(event) });
				}
				return; // stateful events preceding capture are already in the snapshot
			}
			send(ws, { t: "event", sessionId, event: wireEvent(event) });
		});
		ws.data.subs.set(sessionId, unsub);
		const summary = handle.summary();
		if (["idle", "waiting", "running", "suspended"].includes(summary.status) || (wasSubscribed && summary.status === "error")) { publish(); return; }
		if (summary.pendingUi > 0) publish(); // attaching to a blocked session_start hook
		void handle.ensureStarted().then(() => {
			if (!publishedFinal) publish();
		}).catch((err: unknown) => {
			if (ws.data.subs.get(sessionId) !== unsub) return;
			if (!live) publish();
			if (!notifiedError) {
				const message = err instanceof Error ? err.message : String(err);
				send(ws, { t: "event", sessionId, event: { kind: "notice", level: "error", message } });
			}
		});
	};

	const unsubscribeSession = (ws: Bun.ServerWebSocket<WsData>, sessionId: string): void => {
		ws.data.subs.get(sessionId)?.();
		ws.data.subs.delete(sessionId);
	};

	const handleWsMessage = (ws: Bun.ServerWebSocket<WsData>, raw: string | Buffer): void => {
		let frame: unknown;
		try {
			frame = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
		} catch {
			return;
		}
		if (!isRecord(frame) || typeof frame.t !== "string") return;
		const client = frame as ClientFrame;
		switch (client.t) {
			case "ping":
				send(ws, { t: "pong" });
				return;
			case "subscribe":
				if (typeof client.sessionId === "string") subscribeSession(ws, client.sessionId);
				return;
			case "unsubscribe":
				if (typeof client.sessionId === "string") unsubscribeSession(ws, client.sessionId);
				return;
			case "cmd": {
				const { reqId, sessionId, cmd } = client;
				if (typeof reqId !== "string" || typeof sessionId !== "string" || !isRecord(cmd)) return;
				const handle = hub.get(sessionId);
				if (!handle) {
					send(ws, { t: "cmd_result", reqId, ok: false, error: `Unknown session: ${sessionId}`, code: "not_found" });
					return;
				}
				handle
					.command(cmd, { kind: "web" })
					.then(data => {
						// Older pages are transcript rows like the snapshot's: same projection.
						if (cmd.type === "older_messages" && isRecord(data) && Array.isArray(data.messages)) data = { ...data, messages: wireRows(data.messages as DisplayMessage[]) };
						send(ws, { t: "cmd_result", reqId, ok: true, ...(data === undefined ? {} : { data }) });
					})
					.catch((err: unknown) => {
						const message = err instanceof Error ? err.message : String(err);
						const code = err instanceof WorkspaceError ? err.code : undefined;
						send(ws, { t: "cmd_result", reqId, ok: false, error: message, ...(code !== undefined ? { code } : {}) });
					});
				return;
			}
			default:
				return;
		}
	};

	const serveStatic = async (pathname: string, req: Request): Promise<Response> => {
		const headers = { "Content-Security-Policy": "frame-ancestors 'none'", "X-Frame-Options": "DENY" };
		const indexFile = Bun.file(join(distDir, "index.html"));
		if (pathname !== "/") {
			const relative = normalize(pathname).replace(/^\/+/, "");
			if (!relative.startsWith("..") && relative !== "") {
				const path = join(distDir, relative);
				const meta = await stat(path, { bigint: true }).catch(() => null);
				if (meta?.isFile()) {
					const file = Bun.file(path);
					const etag = `W/"${meta.ino.toString(16)}-${meta.ctimeNs.toString(16)}-${meta.size.toString(16)}"`;
					const h = new Headers(headers);
					h.set("ETag", etag);
					h.set("Cache-Control", "no-cache"); // asset names are stable across builds
					const compressible = /\.(?:js|css)$/.test(relative);
					if (compressible) h.set("Vary", "Accept-Encoding");
					const condition = req.headers.get("If-None-Match");
					if (condition && condition.split(",").some(v => v.trim() === "*" || v.trim().replace(/^W\//, "") === etag.slice(2))) {
						return new Response(null, { status: 304, headers: h });
					}
					h.set("Content-Type", file.type || "application/octet-stream");
					if (compressible && !req.headers.has("Range") && acceptsGzip(req.headers.get("Accept-Encoding"))) {
						const gzPath = `${path}.gz`;
						const compressed = await stat(gzPath, { bigint: true }).catch(() => null);
						if (compressed?.isFile() && compressed.ctimeNs >= meta.ctimeNs && compressed.mtimeNs >= meta.mtimeNs) {
							h.set("Content-Encoding", "gzip");
							return new Response(Bun.file(gzPath), { headers: h });
						}
					}
					return new Response(file, { headers: h });
				}
			}
		}
		const htmlHeaders = { ...headers, "Cache-Control": "no-cache", "Content-Type": "text/html; charset=utf-8" };
		if (await indexFile.exists()) return new Response(indexFile, { headers: htmlHeaders });
		return new Response(NOT_BUILT_PAGE, { headers: htmlHeaders });
	};

	const handleApi = async (req: Request, url: URL, server: Bun.Server<WsData>): Promise<Response> => {
		const { pathname } = url;
		const method = req.method.toUpperCase();
		// Routes that skip the auth cookie.
		if (method === "GET" && pathname === "/api/health") return json({ ok: true, version: options.version });
		if (method === "GET" && pathname === "/api/me") {
			return json({ authenticated: auth.authenticated(req), passwordRequired: auth.passwordRequired });
		}
		const login = method === "POST" && pathname === "/api/login";
		if (!login && !auth.authenticated(req)) return errorJson("Authentication required", 401);
		const uploadMatch = method === "POST" ? /^\/api\/sessions\/([^/]+)\/uploads$/.exec(pathname) : null;
		if (uploadMatch?.[1] !== undefined) {
			if (!/^application\/octet-stream(?:\s*;|$)/i.test(req.headers.get("content-type")?.trim() ?? "")) {
				return errorJson("Content-Type must be application/octet-stream", 415);
			}
			const sessionId = decodeURIComponent(uploadMatch[1]);
			if (!hub.get(sessionId)) return errorJson(`Unknown session: ${sessionId}`, 404);
			return await handleSessionUpload(hub.stateDir, sessionId, req);
		}
		if ((method === "POST" || method === "DELETE") && !/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type")?.trim() ?? "")) {
			return errorJson("Content-Type must be application/json", 415);
		}
		const readJsonBody = async (): Promise<unknown | Response> => {
			const len = Number(req.headers.get("content-length"));
			if (Number.isFinite(len) && len > 64 * 1024) return errorJson("Request body too large", 413);
			const buf = await req.arrayBuffer().catch(() => null);
			if (!buf) return null;
			if (buf.byteLength > 64 * 1024) return errorJson("Request body too large", 413);
			if (buf.byteLength === 0) return null;
			try { return JSON.parse(new TextDecoder().decode(buf)); }
			catch { return null; }
		};
		if (login) {
			if (!auth.passwordRequired) return json({ ok: true });
			const body = await readJsonBody();
			if (body instanceof Response) return body;
			const password = isRecord(body) && typeof body.password === "string" ? body.password : "";
			const ip = server.requestIP(req)?.address ?? "unknown";
			const result = auth.tryLogin(password, ip);
			if (!result.ok) return errorJson(result.status === 429 ? "Too many attempts, try again later" : "Invalid password", result.status);
			return json({ ok: true }, 200, { "Set-Cookie": auth.cookieHeader(result.token, auth.requestSecure(req)) });
		}
		if (method === "POST" && pathname === "/api/logout") {
			const revoked = auth.logout(req);
			if (revoked) for (const ws of sockets) if (ws.data.authToken === revoked) ws.terminate();
			return json({ ok: true }, 200, { "Set-Cookie": auth.clearCookieHeader() });
		}
		if (method === "GET" && pathname === "/api/sessions") return json(hub.list());
		if (method === "POST" && pathname === "/api/fs/mkdir") {
			const body = await readJsonBody();
			if (body instanceof Response) return body;
			if (!isRecord(body)) return errorJson("Body must be { parent, name }", 400);
			return await handleFsMkdir(body.parent, body.name);
		}
		if (method === "POST" && pathname === "/api/sessions") {
			const body = await readJsonBody();
			if (body instanceof Response) return body;
			const ephemeral = isRecord(body) && body.ephemeral === true;
			if (!isRecord(body) || (!ephemeral && typeof body.cwd !== "string")) return errorJson("Body must be a CreateSessionRequest with `cwd`", 400);
			const request: CreateSessionRequest = ephemeral
				? { ephemeral: true, ...(typeof body.cwd === "string" && body.cwd.trim() ? { cwd: body.cwd } : {}) }
				: { cwd: body.cwd as string };
			if (typeof body.preset === "string") request.preset = body.preset;
			if (typeof body.model === "string") request.model = body.model;
			if (typeof body.thinkingLevel === "string") request.thinkingLevel = body.thinkingLevel;
			if (typeof body.resumeSessionId === "string") request.resumeSessionId = body.resumeSessionId;
			if (typeof body.name === "string") request.name = body.name;
			const handle = await hub.create(request);
			return json(handle.summary(), 201);
		}
		const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
		if (method === "DELETE" && sessionMatch?.[1] !== undefined) {
			await hub.close(decodeURIComponent(sessionMatch[1]));
			return json({ ok: true });
		}
		// Read-only view for tools (e.g. `omp-ws-ctl`): never spawns omp, so dormant sessions stay dormant.
		const snapshotMatch = method === "GET" ? /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname) : null;
		if (snapshotMatch?.[1] !== undefined) {
			const sessionId = decodeURIComponent(snapshotMatch[1]);
			const handle = hub.get(sessionId);
			if (!handle) return errorJson(`Unknown session: ${sessionId}`, 404, "not_found");
			const snapshot = handle.currentSnapshot();
			const limit = Number(url.searchParams.get("messages") ?? Number.NaN);
			if (Number.isInteger(limit) && limit >= 0 && limit < snapshot.messages.length) {
				snapshot.messages = snapshot.messages.slice(snapshot.messages.length - limit);
				snapshot.hasMore = true;
			}
			return json(wireSnapshot(snapshot));
		}
		if (method === "GET" && pathname === "/api/presets") return json(await hub.presets());
		if (method === "GET" && pathname === "/api/omp-sessions") return json(await hub.resumableSessions());
		if (method === "GET" && pathname === "/api/fs/list") return await handleFsList(url.searchParams.get("path"));
		if (method === "GET" && pathname === "/api/fs/dirs") return await handleFsDirs(url.searchParams.get("path"), url.searchParams.get("limit"));
		if (method === "GET" && pathname === "/api/fs/search") return await handleFsSearch(url.searchParams.get("cwd"), url.searchParams.get("q"), url.searchParams.get("limit"));
		if (method === "GET" && pathname === "/api/fs/read") return await handleFsRead(url.searchParams.get("path"));
		if (method === "GET" && pathname === "/api/fs/raw") {
			return await handleFsRaw(url.searchParams.get("path"), url.searchParams.get("render") === "1", url.searchParams.get("download") === "1");
		}
		if (method === "GET" && pathname === "/api/fs/preview") {
			server.timeout(req, 0); // Queueing plus conversion can exceed Bun's 10-second idle timeout.
			return await handleFsPreview(url.searchParams.get("path"), previews, req.signal);
		}
		if (method === "GET" && pathname === "/api/git/status") return await handleGitStatus(url.searchParams.get("cwd"));
		if (method === "GET" && pathname === "/api/git/diff") {
			return await handleGitDiff(url.searchParams.get("cwd"), url.searchParams.get("rev"), url.searchParams.get("path"));
		}
		return errorJson("Not found", 404);
	};

	const server = Bun.serve<WsData>({
		hostname: options.hostname,
		port: options.port,
		maxRequestBodySize: MAX_UPLOAD_BYTES, // binary session uploads capped at 50 MiB; JSON routes enforce 64 KiB in handleApi
		async fetch(req, srv) {
			const url = new URL(req.url);
			const method = req.method.toUpperCase();
			// Mandatory drive-by protection, password or not.
			if (!auth.hostAllowed(req.headers.get("host"))) return new Response("Misdirected Request", { status: 421 });
			const canvasMatch = /^\/canvas\/([A-Za-z0-9_-]+)\/(.*)$/.exec(url.pathname);
			if (canvasMatch?.[1] !== undefined && method === "GET") {
				let subpath: string;
				try { subpath = decodeURIComponent(canvasMatch[2] ?? ""); }
				catch { return new Response("Invalid asset path", { status: 400 }); }
				return await hub.canvas.serve(canvasMatch[1], subpath);
			}
			const isWs = url.pathname === WS_PATH;
			if ((method !== "GET" && method !== "HEAD") || isWs) {
				if (!auth.originAllowed(req)) return new Response("Forbidden", { status: 403 });
			}
			if (isWs) {
				if (auth.passwordRequired && !auth.authenticated(req)) return new Response("Authentication required", { status: 401 });
				if (srv.upgrade(req, { data: { subs: new Map<string, () => void>(), authToken: auth.cookieToken(req) } })) return undefined as unknown as Response;
				return new Response("WebSocket upgrade failed", { status: 400 });
			}
			if (url.pathname.startsWith("/api/")) {
				let response: Response;
				try {
					response = await handleApi(req, url, srv);
				} catch (err) {
					if (err instanceof WorkspaceError) response = errorJson(err.message, statusForWorkspaceError(err), err.code);
					else {
						const message = err instanceof Error ? err.message : String(err);
						log("error", `API ${method} ${url.pathname} failed: ${message}`);
						response = errorJson(message, 500);
					}
				}
				response.headers.set("Cache-Control", "private, no-store");
				response.headers.set("Referrer-Policy", "no-referrer");
				return response;
			}
			if (method !== "GET" && method !== "HEAD") return errorJson("Method not allowed", 405);
			// Static SPA assets stay reachable without auth: the shell renders the login screen.
			return await serveStatic(url.pathname, req);
		},
		websocket: {
			maxPayloadLength: MAX_WS_COMMAND_BYTES, // image pastes exceed Bun's 16 MiB default
			closeOnBackpressureLimit: true, // a dropped delta requires reconnect + fresh snapshot
			// Snapshots are mostly JSON text; behind a tunnel, compressing them is most of a session switch.
			perMessageDeflate: true,
			open(ws) {
				sockets.add(ws);
				send(ws, { t: "hello", version: options.version, user: { authenticated: true, passwordRequired: auth.passwordRequired }, serverNow: Date.now() });
				send(ws, { t: "sessions", sessions: hub.list() });
			},
			message(ws, raw) {
				handleWsMessage(ws, raw as string | Buffer);
			},
			close(ws) {
				sockets.delete(ws);
				for (const unsub of ws.data.subs.values()) unsub();
				ws.data.subs.clear();
			},
		},
	});

	const port = server.port ?? options.port;
	return {
		server,
		url: `http://${options.hostname.includes(":") ? `[${options.hostname}]` : options.hostname}:${port}`,
		port,
		async stop() {
			unsubscribeHub();
			for (const ws of sockets) ws.close(1001, "Server shutting down");
			await Promise.all([previews.stop(), server.stop(true)]);
		},
	};
}
