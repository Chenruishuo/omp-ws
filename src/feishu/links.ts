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
	constructor(private readonly path: string) {}

	async load(): Promise<void> {
		let text: string;
		try {
			text = await readFile(this.path, "utf8");
		} catch {
			this.links = [];
			return;
		}
		this.links = [];
		try {
			const parsed: unknown = JSON.parse(text);
			if (isRecord(parsed) && Array.isArray(parsed.links)) {
				for (const entry of parsed.links) {
					if (!isRecord(entry)) continue;
					const { chatId, sessionId, linkedAt } = entry;
					if (typeof chatId === "string" && typeof sessionId === "string" && chatId && sessionId) {
						this.links.push({ chatId, sessionId, linkedAt: typeof linkedAt === "number" ? linkedAt : 0 });
					}
				}
			}
		} catch {
			// corrupt file: start empty, next save rewrites it
		}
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
		const removed = this.links.filter((l) => l.chatId === chatId || l.sessionId === sessionId);
		this.links = this.links.filter((l) => l.chatId !== chatId && l.sessionId !== sessionId);
		this.links.push({ chatId, sessionId, linkedAt: now });
		await this.save();
		return removed;
	}

	async unlinkChat(chatId: string): Promise<FeishuLink | undefined> {
		const found = this.byChat(chatId);
		if (!found) return undefined;
		this.links = this.links.filter((l) => l !== found);
		await this.save();
		return found;
	}

	async unlinkSession(sessionId: string): Promise<FeishuLink | undefined> {
		const found = this.bySession(sessionId);
		if (!found) return undefined;
		this.links = this.links.filter((l) => l !== found);
		await this.save();
		return found;
	}

	async remove(link: FeishuLink): Promise<void> {
		this.links = this.links.filter((l) => l !== link);
		await this.save();
	}

	private async save(): Promise<void> {
		const payload = JSON.stringify({ links: this.links }, null, "\t");
		await mkdir(dirname(this.path), { recursive: true });
		const tmp = `${this.path}.tmp`;
		await writeFile(tmp, payload, "utf8");
		await rename(tmp, this.path);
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

	private prune(): void {
		const now = this.now();
		for (const [code, entry] of this.codes) {
			if (entry.expiresAt <= now) this.codes.delete(code);
		}
	}
}
