// Feishu bridge configuration: <stateDir>/secrets/feishu.env.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

export interface FeishuConfig {
	appId: string;
	appSecret: string;
	domain: "feishu" | "lark";
}

export type FeishuLog = (level: "info" | "warn" | "error", msg: string) => void;

export function feishuEnvPath(stateDir: string): string {
	return join(stateDir, "secrets", "feishu.env");
}

/** Parses a minimal KEY=VALUE env file (comments, blank lines, optional quotes, `export ` prefix). */
export function parseEnvFile(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		let key = line.slice(0, eq).trim();
		if (key.startsWith("export ")) key = key.slice("export ".length).trim();
		let value = line.slice(eq + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
			(value.startsWith("'") && value.endsWith("'") && value.length >= 2)
		) {
			value = value.slice(1, -1);
		}
		if (key) out[key] = value;
	}
	return out;
}

/**
 * Loads the Feishu bridge config. Returns null (bridge disabled) when the env
 * file is absent, group/world readable, or incomplete. Never logs secrets.
 */
export async function loadFeishuConfig(stateDir: string, log: FeishuLog): Promise<FeishuConfig | null> {
	const path = feishuEnvPath(stateDir);
	let text: string;
	try {
		const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
		try {
			const st = await file.stat();
			if (!st.isFile() || (st.mode & 0o077) !== 0) {
				log("warn", `feishu: refusing to load ${path}: expected a private regular file; run \`chmod 600 ${path}\``);
				return null;
			}
			text = await file.readFile("utf8");
		} finally {
			await file.close();
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") log("warn", `feishu: cannot read ${path}`);
		return null;
	}
	const env = parseEnvFile(text);
	const appId = env.FEISHU_APP_ID ?? "";
	const appSecret = env.FEISHU_APP_SECRET ?? "";
	if (!appId || !appSecret) {
		log("warn", `feishu: ${path} must set FEISHU_APP_ID and FEISHU_APP_SECRET; bridge disabled`);
		return null;
	}
	const rawDomain = env.FEISHU_DOMAIN ?? "feishu";
	let domain: "feishu" | "lark" = "feishu";
	if (rawDomain === "lark") domain = "lark";
	else if (rawDomain !== "feishu") log("warn", "feishu: unknown FEISHU_DOMAIN, using feishu");
	return { appId, appSecret, domain };
}
