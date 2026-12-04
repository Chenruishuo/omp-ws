import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFeishuConfig, parseEnvFile } from "../../src/feishu/config.ts";
import { startFeishuBridge } from "../../src/feishu/index.ts";
import { FakeHub } from "./fakes.ts";

async function stateDirWithEnv(content: string, mode: number): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "omp-ws-feishu-"));
	await mkdir(join(dir, "secrets"), { recursive: true });
	const path = join(dir, "secrets", "feishu.env");
	await writeFile(path, content, "utf8");
	await chmod(path, mode);
	return dir;
}

const VALID_ENV = "FEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=shhh\n";

describe("feishu config", () => {
	test("absent env file disables the bridge (startFeishuBridge returns null)", async () => {
		const dir = await mkdtemp(join(tmpdir(), "omp-ws-feishu-"));
		const logs: string[] = [];
		const bridge = await startFeishuBridge(new FakeHub(), { stateDir: dir, log: (_l, m) => logs.push(m) });
		expect(bridge).toBeNull();
	});

	test("group/world readable env file is refused with a chmod hint", async () => {
		const dir = await stateDirWithEnv(VALID_ENV, 0o644);
		const logs: { level: string; msg: string }[] = [];
		const config = await loadFeishuConfig(dir, (level, msg) => logs.push({ level, msg }));
		expect(config).toBeNull();
		expect(logs.some((l) => l.level === "warn" && l.msg.includes("chmod 600"))).toBe(true);
		// Secrets never logged.
		expect(logs.every((l) => !l.msg.includes("shhh"))).toBe(true);
	});

	test("valid env file loads with the default feishu domain", async () => {
		const dir = await stateDirWithEnv(VALID_ENV, 0o600);
		const config = await loadFeishuConfig(dir, () => {});
		expect(config).toEqual({ appId: "cli_test", appSecret: "shhh", domain: "feishu" });
	});

	test("FEISHU_DOMAIN=lark is honored", async () => {
		const dir = await stateDirWithEnv(`${VALID_ENV}FEISHU_DOMAIN=lark\n`, 0o600);
		const config = await loadFeishuConfig(dir, () => {});
		expect(config?.domain).toBe("lark");
	});

	test("missing app id/secret disables the bridge", async () => {
		const dir = await stateDirWithEnv("FEISHU_APP_ID=cli_only\n", 0o600);
		expect(await loadFeishuConfig(dir, () => {})).toBeNull();
	});

	test("parseEnvFile handles comments, quotes and export prefixes", () => {
		const env = parseEnvFile(`# comment\nexport A="x y"\nB='z'\nC=plain\n\nnot-a-pair\n`);
		expect(env).toEqual({ A: "x y", B: "z", C: "plain" });
	});
});
