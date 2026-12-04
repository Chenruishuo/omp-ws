// Password login, session cookies, Host/Origin drive-by protection.
import { createHash, timingSafeEqual } from "node:crypto";

export const AUTH_COOKIE = "omp_ws_auth";
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_ATTEMPTS = 5;

const LOOPBACK_HOSTS: Record<string, true> = {
	localhost: true,
	"127.0.0.1": true,
	"::1": true,
	"[::1]": true,
};

export interface AuthOptions {
	password?: string;
	/** Extra `Host` values accepted besides loopback names (`--allowed-host`). */
	allowedHosts?: string[];
	/** The host omp-ws listens on (always an accepted Host value). */
	listenHost?: string;
}

/** Strips the port of a Host header value; keeps `[...]` IPv6 brackets. */
function hostWithoutPort(host: string): string {
	const s = host.trim().toLowerCase();
	if (!s.startsWith("[") && s.indexOf(":") !== s.lastIndexOf(":")) return `[${s}]`;
	const match = /^(\[[a-f\d:.]+\]|[a-z\d._-]+)(?::(\d{1,5}))?$/.exec(s);
	return match && Number(match[2] ?? 0) <= 65535 ? match[1]! : "";
}

function digest(value: string): Buffer {
	return createHash("sha256").update(value, "utf8").digest();
}

export class Auth {
	readonly passwordRequired: boolean;

	private readonly passwordDigest: Buffer | null;
	private readonly allowedHosts: Set<string>;
	private readonly tokens = new Set<string>();
	private readonly loginAttempts = new Map<string, number[]>();
	private nextSweep = 0;

	constructor(options: AuthOptions = {}) {
		this.passwordRequired = options.password !== undefined && options.password !== "";
		this.passwordDigest = this.passwordRequired && options.password !== undefined ? digest(options.password) : null;
		this.allowedHosts = new Set((options.allowedHosts ?? []).map(h => hostWithoutPort(h)));
		if (options.listenHost !== undefined && options.listenHost !== "") {
			this.allowedHosts.add(hostWithoutPort(options.listenHost));
		}
	}

	/** Host check (DNS-rebinding protection): loopback, listen host, or --allowed-host. */
	hostAllowed(hostHeader: string | null): boolean {
		if (hostHeader === null || hostHeader === "") return false;
		const host = hostWithoutPort(hostHeader);
		return !!host && (LOOPBACK_HOSTS[host] === true || this.allowedHosts.has(host));
	}

	/** Origin check for WS upgrades and non-GET routes: absent, or same host. */
	originAllowed(req: Request): boolean {
		const origin = req.headers.get("origin");
		if (origin === null) return true;
		const host = req.headers.get("host");
		if (!host || !this.hostAllowed(host)) return false;
		try {
			return origin === new URL(`${this.requestSecure(req) ? "https" : "http"}://${host}`).origin;
		} catch {
			return false;
		}
	}

	/** Constant-time password check with a per-IP rate limit. */
	tryLogin(password: string, ip: string): { ok: true; token: string } | { ok: false; status: 401 | 429 } {
		const now = Date.now();
		if (now >= this.nextSweep) {
			for (const [key, failures] of this.loginAttempts) {
				if (now - failures[failures.length - 1]! >= LOGIN_WINDOW_MS) this.loginAttempts.delete(key);
			}
			this.nextSweep = now + LOGIN_WINDOW_MS;
		}
		const attempts = (this.loginAttempts.get(ip) ?? []).filter(t => now - t < LOGIN_WINDOW_MS);
		if (attempts.length >= LOGIN_MAX_ATTEMPTS) {
			this.loginAttempts.set(ip, attempts);
			return { ok: false, status: 429 };
		}
		const matches = this.passwordDigest !== null && timingSafeEqual(digest(password), this.passwordDigest);
		if (!matches) {
			attempts.push(now);
			this.loginAttempts.set(ip, attempts);
			return { ok: false, status: 401 };
		}
		this.loginAttempts.delete(ip);
		const bytes = new Uint8Array(32);
		crypto.getRandomValues(bytes);
		const token = Buffer.from(bytes).toString("base64url");
		this.tokens.add(token);
		return { ok: true, token };
	}

	authenticated(req: Request): boolean {
		if (!this.passwordRequired) return true;
		const token = this.cookieToken(req);
		return token !== null && this.tokens.has(token);
	}

	logout(req: Request): string | null {
		const token = this.cookieToken(req);
		if (token !== null) this.tokens.delete(token);
		return token;
	}

	cookieHeader(token: string, secure: boolean): string {
		return `${AUTH_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/${secure ? "; Secure" : ""}`;
	}

	clearCookieHeader(): string {
		return `${AUTH_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
	}

	/** Whether the request arrived over https (directly or via a proxy). */
	requestSecure(req: Request): boolean {
		if (req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https") return true;
		try {
			return new URL(req.url).protocol === "https:";
		} catch {
			return false;
		}
	}

	cookieToken(req: Request): string | null {
		const cookie = req.headers.get("cookie");
		if (cookie === null) return null;
		for (const part of cookie.split(";")) {
			const eq = part.indexOf("=");
			if (eq < 0) continue;
			if (part.slice(0, eq).trim() === AUTH_COOKIE) return part.slice(eq + 1).trim();
		}
		return null;
	}
}
