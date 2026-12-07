import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { isRecord } from "../../src/shared/messages.ts";
import { OmpRpcClient, RpcChunkAssembler, RpcError, type RpcExitInfo } from "../../src/server/rpc-client.ts";
import type { OmpFrame } from "../../src/shared/protocol.ts";

const FAKE_OMP = new URL("../fixtures/fake-omp.ts", import.meta.url).pathname;

function chunkFrames(payload: string, pieceSize: number, chunkId = "ck-1"): Record<string, unknown>[] {
	const buf = Buffer.from(payload, "utf8");
	const count = Math.ceil(buf.byteLength / pieceSize);
	const frames: Record<string, unknown>[] = [];
	for (let index = 0; index < count; index++) {
		frames.push({
			type: "rpc_chunk",
			chunkId,
			index,
			count,
			byteLength: buf.byteLength,
			data: buf.subarray(index * pieceSize, (index + 1) * pieceSize).toString("base64"),
		});
	}
	return frames;
}

describe("RpcChunkAssembler", () => {
	test("reassembles a valid multi-chunk sequence", () => {
		const payload = JSON.stringify({ type: "notice", text: "x".repeat(100) });
		const assembler = new RpcChunkAssembler();
		const frames = chunkFrames(payload, 16);
		expect(frames.length).toBeGreaterThan(2);
		let result: string | null = null;
		for (const frame of frames) result = assembler.push(frame);
		expect(result).toBe(payload);
		expect(assembler.pending).toBe(false);
	});

	test("rejects interleaved sequences", () => {
		const assembler = new RpcChunkAssembler();
		const a = chunkFrames("aaaaaaaaaaaaaaaaaaaa", 8, "a");
		const b = chunkFrames("bbbbbbbbbbbbbbbbbbbb", 8, "b");
		expect(assembler.push(a[0]!)).toBeNull();
		expect(() => assembler.push(b[0]!)).toThrow(RpcError);
		expect(assembler.pending).toBe(false);
	});

	test("rejects out-of-order and non-zero-start indices", () => {
		const assembler = new RpcChunkAssembler();
		const frames = chunkFrames("cccccccccccccccccccc", 8);
		expect(() => assembler.push(frames[1]!)).toThrow(/start at index 0/);
		expect(assembler.push(frames[0]!)).toBeNull();
		expect(() => assembler.push(frames[2]!)).toThrow(/Out-of-order/);
	});

	test("rejects byteLength mismatches", () => {
		const assembler = new RpcChunkAssembler();
		const frames = chunkFrames("dddddddddddddddd", 8);
		for (const frame of frames) frame.byteLength = 9999;
		expect(() => {
			for (const frame of frames) assembler.push(frame);
		}).toThrow(/mismatch|exceeds/);
	});

	test("enforces the reassembly limit", () => {
		const assembler = new RpcChunkAssembler(32);
		const frames = chunkFrames("e".repeat(64), 16);
		expect(() => assembler.push(frames[0]!)).toThrow(/limit/);
	});

	test("rejects invalid UTF-8 payloads", () => {
		const assembler = new RpcChunkAssembler();
		const metadata = { type: "rpc_chunk", chunkId: "u", count: 2, byteLength: 3 };
		assembler.push({ ...metadata, index: 0, data: "/w==" });
		expect(() => assembler.push({ ...metadata, index: 1, data: "/v0=" })).toThrow(/UTF-8/);
	});

	test("interrupt() fails an open sequence", () => {
		const assembler = new RpcChunkAssembler();
		assembler.push(chunkFrames("ffffffffffffffff", 8)[0]!);
		expect(() => assembler.interrupt()).toThrow(/interrupted/);
		expect(assembler.pending).toBe(false);
		assembler.interrupt(); // no-op when idle
	});

	test("rejects malformed chunk frames", () => {
		const assembler = new RpcChunkAssembler();
		expect(() => assembler.push({ type: "rpc_chunk", chunkId: "", index: 0, count: 1, byteLength: 1, data: "QQ==" })).toThrow(/Malformed/);
		expect(() => assembler.push({ type: "rpc_chunk", chunkId: "g", index: 0.5, count: 1, byteLength: 1, data: "QQ==" })).toThrow(/Malformed/);
	});

	test.each(["Zh==", "Zm9=", " Z g = =", "YW-J"])("rejects noncanonical base64 chunk %p", data => {
		const assembler = new RpcChunkAssembler();
		expect(() => assembler.push({ type: "rpc_chunk", chunkId: "x", count: 2, byteLength: 4, index: 0, data })).toThrow(RpcError);
		expect(assembler.pending).toBe(false);
	});
});

interface ClientHarness {
	client: OmpRpcClient;
	frames: OmpFrame[];
	exit: Promise<RpcExitInfo>;
	waitForFrame(predicate: (frame: OmpFrame) => boolean, timeoutMs?: number): Promise<OmpFrame>;
}

async function startClient(env: Record<string, string> = {}): Promise<ClientHarness> {
	const client = new OmpRpcClient({ ompPath: FAKE_OMP, env, commandTimeoutMs: 5000 });
	const frames: OmpFrame[] = [];
	const waiters: { predicate: (frame: OmpFrame) => boolean; resolve: (frame: OmpFrame) => void }[] = [];
	client.onFrame(frame => {
		frames.push(frame);
		for (let i = waiters.length - 1; i >= 0; i--) {
			const waiter = waiters[i]!;
			if (waiter.predicate(frame)) {
				waiters.splice(i, 1);
				waiter.resolve(frame);
			}
		}
	});
	const { promise: exit, resolve: resolveExit } = Promise.withResolvers<RpcExitInfo>();
	client.onExit(resolveExit);
	await client.start();
	return {
		client,
		frames,
		exit,
		waitForFrame(predicate, timeoutMs = 5000) {
			const existing = frames.find(predicate);
			if (existing) return Promise.resolve(existing);
			const { promise, resolve, reject } = Promise.withResolvers<OmpFrame>();
			waiters.push({ predicate, resolve });
			setTimeout(() => reject(new Error("timed out waiting for frame")), timeoutMs);
			return promise;
		},
	};
}

describe("OmpRpcClient", () => {
	test("start() negotiates protocol v2 when advertised", async () => {
		const h = await startClient();
		expect(h.client.protocolVersion).toBe(2);
		await h.client.close();
	});

	test("correlates concurrent responses by id", async () => {
		const h = await startClient();
		const [state, commands, subagents] = await Promise.all([
			h.client.request({ type: "get_state" }),
			h.client.request({ type: "get_available_commands" }),
			h.client.request({ type: "get_subagents" }),
		]);
		if (!isRecord(state) || !isRecord(commands) || !isRecord(subagents)) throw new Error("non-object response data");
		expect(state.sessionId).toBe("fake-session");
		expect(Array.isArray(commands.commands)).toBe(true);
		expect(Array.isArray(subagents.subagents)).toBe(true);
		await h.client.close();
	});

	test("rejects on per-command timeout", async () => {
		const h = await startClient();
		await expect(h.client.request({ type: "never_respond" }, { timeoutMs: 150 })).rejects.toMatchObject({ code: "timeout" });
		await h.client.close();
	});

	test("rejects failed responses with RpcError", async () => {
		const h = await startClient();
		await expect(h.client.request({ type: "no_such_command" })).rejects.toBeInstanceOf(RpcError);
		await h.client.close();
	});

	test("reassembles oversized frames sent as rpc_chunk", async () => {
		const h = await startClient({ FAKE_MAX_FRAME: "2048", FAKE_DELAY_MS: "0" });
		const big = "B".repeat(8000);
		await h.client.request({ type: "prompt", message: "BIG 8000" }, { timeoutMs: null });
		const end = await h.waitForFrame(f => f.type === "message_end" && JSON.stringify(f).includes(big));
		if (!isRecord(end.message) || !Array.isArray(end.message.content)) throw new Error("bad message_end");
		const block: unknown = end.message.content[0];
		if (!isRecord(block)) throw new Error("bad content block");
		expect(block.text).toBe(big);
		await h.client.close();
	});

	test("host tool round trip with handler result", async () => {
		const client = new OmpRpcClient({ ompPath: FAKE_OMP, commandTimeoutMs: 5000 });
		const calls: unknown[] = [];
		client.registerHostTool({ name: "canvas_show", description: "test", parameters: { type: "object" } }, args => {
			calls.push(args);
			return { content: [{ type: "text", text: "Canvas updated (v1): Hi" }] };
		});
		const frames: OmpFrame[] = [];
		const { promise: doneEnd, resolve: resolveEnd } = Promise.withResolvers<OmpFrame>();
		client.onFrame(frame => {
			frames.push(frame);
			if (frame.type === "message_end" && JSON.stringify(frame).includes("host done")) resolveEnd(frame);
		});
		await client.start();
		await client.sendHostTools();
		await client.request({ type: "prompt", message: "HOST" }, { timeoutMs: null });
		await doneEnd;
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ html: "<h1>hi</h1>" });
		const toolResult = frames.find(f => f.type === "message_end" && JSON.stringify(f).includes("Canvas updated"));
		expect(toolResult).toBeDefined();
		await client.close();
	});

	test("host tool handler errors produce isError results", async () => {
		const client = new OmpRpcClient({ ompPath: FAKE_OMP, commandTimeoutMs: 5000 });
		client.registerHostTool({ name: "canvas_show", description: "test", parameters: {} }, () => {
			throw new Error("boom-handler");
		});
		const { promise: sawError, resolve } = Promise.withResolvers<OmpFrame>();
		client.onFrame(frame => {
			if (frame.type === "tool_execution_end" && JSON.stringify(frame).includes("boom-handler")) resolve(frame);
		});
		await client.start();
		await client.sendHostTools();
		await client.request({ type: "prompt", message: "HOST" }, { timeoutMs: null });
		const frame = await sawError;
		expect(frame.isError).toBe(true);
		await client.close();
	});

	test("close() ends stdin and reports exit code 0", async () => {
		const h = await startClient();
		await h.client.close();
		const exit = await h.exit;
		expect(exit.code).toBe(0);
		expect(h.client.exited).toBe(true);
	});

	test("crash rejects pending requests and emits exit info", async () => {
		const h = await startClient();
		await expect(h.client.request({ type: "prompt", message: "CRASH" }, { timeoutMs: null })).rejects.toMatchObject({
			code: "process_exited",
		});
		const exit = await h.exit;
		expect(exit.code).toBe(3);
		await expect(h.client.request({ type: "get_state" })).rejects.toMatchObject({ code: "process_exited" });
	});

	test("close() cleans up orphaned descendants in the omp process group", async () => {
		if (process.platform === "win32") return;
		const dir = mkdtempSync(join(tmpdir(), "omp-ws-rpc-pgid-"));
		const script = join(dir, "spawn-child.sh");
		const pidFile = join(dir, "child.pid");
		writeFileSync(
			script,
			`#!/bin/sh\nsleep 30 </dev/null >/dev/null 2>&1 &\necho "$!" > "${pidFile}"\nprintf '{"type":"ready","protocolVersion":2,"supportedProtocolVersions":[2]}\\n'\nwhile IFS= read -r line; do\n  case "$line" in\n    *negotiate_protocol*)\n      id=$(printf '%s' "$line" | sed -n 's/.*"id":"\\([^"]*\\)".*/\\1/p')\n      printf '{"type":"response","id":"%s","command":"negotiate_protocol","success":true,"data":{"protocolVersion":2}}\\n' "$id"\n      ;;\n  esac\ndone\n`,
		);
		chmodSync(script, 0o755);
		try {
			const client = new OmpRpcClient({ ompPath: script, commandTimeoutMs: 5000 });
			await client.start();
			const childPid = Number(readFileSync(pidFile, "utf8").trim());
			expect(childPid).toBeGreaterThan(0);
			await client.close();
			let alive = false;
			try { process.kill(childPid, 0); alive = true; } catch { /* expected ESRCH */ }
			expect(alive).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
