// Chat <-> session links (persisted in <stateDir>/feishu.json) and one-time link codes.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomInt } from "node:crypto";
import { dirname, join } from "node:path";
import { isRecord } from "../shared/messages.ts";

export interface FeishuLink {
	chatId: string;
	sessionId: string;
	linkedAt: number;
}

export function feishuLinksPath(stateDir: string): string {
	return join(stateDir, "feishu.json");
}

/** `{ links: [{ chatId, sessionId, linkedAt }] }`, written atomically (tmp + rename). */
export class LinkStore {
	private links: FeishuLink[] = [];
	private writes: Promise<void> = Promise.resolve();
	constructor(private readonly path: string) {}

	async load(): Promise<void> {
		let text: string;
		try {
			text = await readFile(this.path, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			this.links = [];
			return;
		}
		let parsed: unknown;
		try { parsed = JSON.parse(text); } catch { throw new Error("Invalid feishu.json; restore or repair it before linking"); }
		if (!isRecord(parsed) || !Array.isArray(parsed.links)) throw new Error("Invalid feishu.json link registry");
		const links: FeishuLink[] = [];
		const chats = new Set<string>(), sessions = new Set<string>();
		for (const entry of parsed.links) {
			if (!isRecord(entry)) throw new Error("Invalid feishu.json link");
			const { chatId, sessionId, linkedAt } = entry;
			if (typeof chatId !== "string" || !chatId || typeof sessionId !== "string" || !sessionId || chats.has(chatId) || sessions.has(sessionId)) throw new Error("Invalid or duplicate feishu.json link");
			chats.add(chatId); sessions.add(sessionId);
			links.push({ chatId, sessionId, linkedAt: typeof linkedAt === "number" ? linkedAt : 0 });
		}
		this.links = links;
	}

	list(): readonly FeishuLink[] {
		return this.links;
	}

	byChat(chatId: string): FeishuLink | undefined {
		return this.links.find((l) => l.chatId === chatId);
	}

	bySession(sessionId: string): FeishuLink | undefined {
		return this.links.find((l) => l.sessionId === sessionId);
	}

	/**
	 * Binds `chatId` to `sessionId` (1:1 both ways): any previous link of this
	 * chat and any previous chat of this session are removed and returned.
	 */
	async link(chatId: string, sessionId: string, now: number): Promise<FeishuLink[]> {
		return this.change(() => {
			const removed = this.links.filter(l => l.chatId === chatId || l.sessionId === sessionId);
			const next = this.links.filter(l => l.chatId !== chatId && l.sessionId !== sessionId);
			next.push({ chatId, sessionId, linkedAt: now });
			return [next, removed];
		});
	}

	async unlinkChat(chatId: string): Promise<FeishuLink | undefined> {
		return this.removeWhere(l => l.chatId === chatId);
	}

	async unlinkSession(sessionId: string): Promise<FeishuLink | undefined> {
		return this.removeWhere(l => l.sessionId === sessionId);
	}

	async remove(link: FeishuLink): Promise<void> {
		await this.removeWhere(l => l === link);
	}

	private removeWhere(predicate: (link: FeishuLink) => boolean): Promise<FeishuLink | undefined> {
		return this.change(() => {
			const found = this.links.find(predicate);
			return [found ? this.links.filter(l => l !== found) : this.links, found];
		});
	}

	private change<T>(update: () => [FeishuLink[], T]): Promise<T> {
		const result = this.writes.then(async () => {
			const [next, value] = update();
			if (next !== this.links) {
				await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
				const tmp = `${this.path}.tmp`;
				await writeFile(tmp, JSON.stringify({ links: next }, null, "\t"), { mode: 0o600 });
				await rename(tmp, this.path);
				this.links = next;
			}
			return value;
		});
		this.writes = result.then(() => {}, () => {});
		return result;
	}
}

/** Unambiguous alphabet: no I, L, O, 0, 1. */
export const LINK_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const LINK_CODE_LENGTH = 6;
export const LINK_CODE_TTL_MS = 10 * 60 * 1000;

/** One-time 6-char codes minted by `/link` in a web session, valid 10 minutes. */
export class LinkCodes {
	private readonly codes = new Map<string, { sessionId: string; expiresAt: number }>();
	constructor(private readonly now: () => number) {}

	mint(sessionId: string): string {
		this.prune();
		this.revoke(sessionId);
		let code = "";
		do {
			code = "";
			for (let i = 0; i < LINK_CODE_LENGTH; i++) code += LINK_CODE_ALPHABET[randomInt(LINK_CODE_ALPHABET.length)];
		} while (this.codes.has(code));
		this.codes.set(code, { sessionId, expiresAt: this.now() + LINK_CODE_TTL_MS });
		return code;
	}

	/** Consumes a code (case-insensitive). Returns its session id, or undefined when unknown/expired. */
	consume(raw: string): string | undefined {
		this.prune();
		const code = raw.trim().toUpperCase();
		const entry = this.codes.get(code);
		if (!entry) return undefined;
		this.codes.delete(code);
		return entry.sessionId;
	}

	revoke(sessionId: string): void {
		for (const [code, entry] of this.codes) if (entry.sessionId === sessionId) this.codes.delete(code);
	}

	private prune(): void {
		const now = this.now();
		for (const [code, entry] of this.codes) {
			if (entry.expiresAt <= now) this.codes.delete(code);
		}
	}
}
