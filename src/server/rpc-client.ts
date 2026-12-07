// OmpRpcClient: owns one `omp --mode rpc-ui` child process.
// Implements the transport rules of omp://rpc.md: JSONL framing, protocol v2
// negotiation, `rpc_chunk` reassembly, `id` correlation, host tools.
import { isRecord, type JsonRecord } from "../shared/messages.ts";
import type { OmpFrame, UiResponse } from "../shared/protocol.ts";

export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024;
const MAX_PHYSICAL_BYTES = 1024 * 1024;

export type LogFn = (level: "info" | "warn" | "error", msg: string) => void;

export class RpcError extends Error {
	constructor(
		message: string,
		readonly code?: string,
		readonly command?: string,
	) {
		super(message);
		this.name = "RpcError";
	}
}

function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
}

// ---------------------------------------------------------------------------
// rpc_chunk reassembly (exported for direct unit testing)
// ---------------------------------------------------------------------------

export class RpcChunkAssembler {
	private chunkId: string | null = null;
	private count = 0;
	private byteLength = 0;
	private parts: Uint8Array[] = [];
	private received = 0;
	private minChunkedBytes = 1;

	constructor(private maxBytes: number = DEFAULT_MAX_REASSEMBLED_BYTES) {}

	get pending(): boolean {
		return this.chunkId !== null;
	}

	setLimit(maxBytes: number, physicalFrameBytes?: number): void {
		this.maxBytes = Math.min(DEFAULT_MAX_REASSEMBLED_BYTES, maxBytes);
		this.minChunkedBytes = physicalFrameBytes ?? 1;
	}

	reset(): void {
		this.chunkId = null;
		this.count = 0;
		this.byteLength = 0;
		this.parts = [];
		this.received = 0;
	}

	private fail(msg: string): never {
		this.reset();
		throw new RpcError(msg, "rpc_chunk");
	}

	/** Feed one `rpc_chunk` frame. Returns the reassembled JSON text when complete. */
	push(frame: JsonRecord): string | null {
		const { chunkId, index, count, byteLength, data } = frame;
		if (
			typeof chunkId !== "string" ||
			chunkId.length === 0 || chunkId.length > 128 ||
			typeof index !== "number" ||
			!Number.isInteger(index) ||
			index < 0 ||
			typeof count !== "number" ||
			!Number.isInteger(count) ||
			count < 2 || count > 65536 ||
			typeof byteLength !== "number" ||
			!Number.isInteger(byteLength) ||
			byteLength < this.minChunkedBytes || count > byteLength ||
			typeof data !== "string" || !data.length || data.length > 4 * Math.ceil(1_048_576 / 3) || data.length % 4 !== 0
		) {
			this.fail("Malformed rpc_chunk frame");
		}
		if (this.chunkId === null) {
			if (index !== 0) this.fail(`rpc_chunk sequence must start at index 0 (got ${index})`);
			if (byteLength > this.maxBytes) this.fail(`rpc_chunk byteLength ${byteLength} exceeds reassembly limit ${this.maxBytes}`);
			this.chunkId = chunkId;
			this.count = count;
			this.byteLength = byteLength;
		} else {
			if (chunkId !== this.chunkId) this.fail(`Interleaved rpc_chunk sequences (${this.chunkId} and ${chunkId})`);
			if (count !== this.count || byteLength !== this.byteLength) this.fail("Inconsistent rpc_chunk metadata within a sequence");
			if (index !== this.parts.length) this.fail(`Out-of-order rpc_chunk index ${index}, expected ${this.parts.length}`);
		}
		if (index >= count) this.fail(`rpc_chunk index ${index} out of range for count ${count}`);
		let bytes: Uint8Array;
		try { bytes = Uint8Array.fromBase64(data, { lastChunkHandling: "strict" }); }
		catch { this.fail("Malformed rpc_chunk data"); }
		// Strict decoding rejects nonzero pad bits, but accepts whitespace. A canonical encoding
		// accounts for every input character, including its exact one or two padding characters.
		const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
		if (bytes.length > 1_048_576 || bytes.length !== data.length / 4 * 3 - padding) this.fail("Malformed rpc_chunk data");
		this.received += bytes.byteLength;
		if (this.received > this.byteLength) this.fail("rpc_chunk data exceeds declared byteLength");
		this.parts.push(bytes);
		if (this.parts.length < this.count) return null;
		if (this.received !== this.byteLength) this.fail(`rpc_chunk byteLength mismatch: declared ${this.byteLength}, received ${this.received}`);
		const joined = new Uint8Array(this.received);
		let offset = 0;
		for (const part of this.parts) {
			joined.set(part, offset);
			offset += part.byteLength;
		}
		this.reset();
		try {
			return new TextDecoder("utf-8", { fatal: true }).decode(joined);
		} catch {
			throw new RpcError("rpc_chunk payload is not valid UTF-8", "rpc_chunk");
		}
	}

	/** A non-chunk frame arrived while a sequence was open. */
	interrupt(): void {
		if (this.chunkId === null) return;
		this.fail("rpc_chunk sequence interrupted by another frame");
	}
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface RpcReadyInfo {
	protocolVersion: number;
	supportedProtocolVersions?: number[];
	maxFrameBytes?: number;
	maxReassembledFrameBytes?: number;
	[k: string]: unknown;
}

export interface RpcExitInfo {
	code: number | null;
	stderrTail: string;
	forced?: boolean;
}

export interface HostToolDefinition {
	name: string;
	label?: string;
	description: string;
	parameters: JsonRecord;
	hidden?: boolean;
	loadMode?: "essential" | "discoverable";
	readsSkillUris?: boolean;
}

export type HostToolHandler = (args: JsonRecord, signal: AbortSignal) => Promise<unknown> | unknown;

export interface OmpRpcClientOptions {
	/** Path of the omp executable (default `omp`). */
	ompPath?: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	/** Default per-command timeout; pass `timeoutMs: null` per request to disable. */
	commandTimeoutMs?: number;
	log?: LogFn;
}

export interface PreparedRequest {
	id: string;
	type: string;
	line: string;
}

interface RequestOptions {
	timeoutMs?: number | null;
	onData?: (data: unknown, requestId: string, logicalBytes: number) => void;
}

interface PendingRequest {
	resolve: (data: unknown, logicalBytes: number) => void;
	reject: (err: Error) => void;
	timer: Timer | undefined;
}

const STDERR_TAIL_LINES = 40;

export class OmpRpcClient {
	private readonly ompPath: string;
	private readonly args: string[];
	private readonly cwd: string | undefined;
	private readonly env: Record<string, string> | undefined;
	private readonly commandTimeoutMs: number;
	private readonly log: LogFn;

	private proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | null = null;
	private readonly assembler = new RpcChunkAssembler();
	private terminated = false;
	private stdoutReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	private stderrReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	private readonly pending = new Map<string, PendingRequest>();
	private readonly frameListeners = new Set<(frame: OmpFrame) => void>();
	private readonly exitListeners = new Set<(info: RpcExitInfo) => void>();
	private readonly hostTools = new Map<string, { definition: HostToolDefinition; handler: HostToolHandler }>();
	private readonly hostCalls = new Map<string, AbortController>();
	private readonly stderrTail: string[] = [];

	private seq = 0;
	private maxInputBytes = DEFAULT_MAX_REASSEMBLED_BYTES;
	private maxPhysicalBytes = MAX_PHYSICAL_BYTES;
	private readyResolve: ((info: RpcReadyInfo) => void) | null = null;
	private closing = false;
	private hasExited = false;
	private forcedKill = false;
	private exitDone: Promise<RpcExitInfo> | null = null;
	private exitInfo: RpcExitInfo | null = null;
	private closePromise: Promise<RpcExitInfo | null> | null = null;
	protocolVersion = 1;

	constructor(options: OmpRpcClientOptions = {}) {
		this.ompPath = options.ompPath ?? "omp";
		this.args = options.args ?? [];
		this.cwd = options.cwd;
		this.env = options.env;
		this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
		this.log = options.log ?? (() => {});
	}

	get exited(): boolean {
		return this.hasExited;
	}

	onFrame(listener: (frame: OmpFrame) => void): () => void {
		this.frameListeners.add(listener);
		return () => this.frameListeners.delete(listener);
	}

	onExit(listener: (info: RpcExitInfo) => void): () => void {
		this.exitListeners.add(listener);
		return () => this.exitListeners.delete(listener);
	}

	registerHostTool(definition: HostToolDefinition, handler: HostToolHandler): void {
		this.hostTools.set(definition.name, { definition, handler });
	}

	/** Sends `set_host_tools` with every registered definition. */
	async sendHostTools(): Promise<unknown> {
		const tools = [...this.hostTools.values()].map(entry => entry.definition);
		return await this.request({ type: "set_host_tools", tools });
	}

	/** Spawns omp, waits for `ready`, negotiates protocol v2 when advertised. */
	async start(): Promise<RpcReadyInfo> {
		if (this.proc) throw new RpcError("OmpRpcClient already started");
		try {
			this.proc = Bun.spawn({
				cmd: [this.ompPath, ...this.args],
				cwd: this.cwd,
				env: { ...process.env, ...this.env, OMP_WS_PASSWORD: undefined },
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				// Give each omp session its own process group on POSIX so close()/suspend() can clean up orphaned workers (e.g. eval/GPU children).
				...(process.platform !== "win32" ? { detached: true } : {}),
			});
		} catch (err) {
			this.hasExited = true;
			throw new RpcError(`Failed to spawn ${this.ompPath}: ${errorMessage(err)}`, "spawn_failed");
		}
		const { promise: readyPromise, resolve: readyResolve, reject: readyReject } = Promise.withResolvers<RpcReadyInfo>();
		this.readyResolve = readyResolve;
		const readyTimer = setTimeout(() => readyReject(new RpcError("Timed out waiting for omp ready frame", "ready_timeout")), 30_000);
		readyTimer.unref();
		void this.proc.exited.then(code => {
			readyReject(new RpcError(`omp exited before ready (code ${code}): ${this.stderrTail.join("\n")}`, "spawn_failed"));
		});
		const stdoutDone = this.readStdout();
		const stderrDone = this.readStderr();
		const drainStreams = async () => {
			await this.proc!.exited;
			const { promise: limit, resolve: done } = Promise.withResolvers<boolean>();
			const timer = setTimeout(() => done(true), 500);
			timer.unref();
			try {
				const timedOut = await Promise.race([Promise.allSettled([stdoutDone, stderrDone]).then(() => false), limit]);
				if (timedOut) {
					this.terminated = true;
					void this.stdoutReader?.cancel().catch(() => {});
					void this.stderrReader?.cancel().catch(() => {});
				}
			} finally {
				clearTimeout(timer);
			}
		};
		this.exitDone = drainStreams().then(() => {
			this.terminated = true;
			return this.finishExit();
		});
		const ready = await readyPromise.finally(() => clearTimeout(readyTimer));
		if (typeof ready.maxReassembledFrameBytes === "number" && ready.maxReassembledFrameBytes > 0) {
			this.assembler.setLimit(ready.maxReassembledFrameBytes, ready.maxFrameBytes);
			this.maxInputBytes = Math.min(DEFAULT_MAX_REASSEMBLED_BYTES, ready.maxReassembledFrameBytes);
		}
		if (Array.isArray(ready.supportedProtocolVersions) && ready.supportedProtocolVersions.includes(2)) {
			// An interactive session_start hook can take arbitrarily long to answer.
			await this.request({ type: "negotiate_protocol", protocolVersion: 2 }, { timeoutMs: null, onData: () => { this.protocolVersion = 2; } });
		}
		return ready;
	}

	/** Serialize and size-check without writing, e.g. before moving the native leaf for an edit. */
	prepareRequest(command: JsonRecord): PreparedRequest {
		const id = `c${++this.seq}`;
		return { id, type: String(command.type), line: this.encodeFrame({ ...command, id }) };
	}

	request(command: JsonRecord, options?: RequestOptions): Promise<unknown> {
		try { return this.sendPrepared(this.prepareRequest(command), options); }
		catch (err) { return Promise.reject(err); }
	}

	sendPrepared({ id, type, line }: PreparedRequest, options?: RequestOptions): Promise<unknown> {
		const timeoutMs = options?.timeoutMs === undefined ? this.commandTimeoutMs : options.timeoutMs;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		let timer: Timer | undefined;
		if (timeoutMs !== null && timeoutMs > 0) {
			timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new RpcError(`Command ${type} timed out after ${timeoutMs}ms`, "timeout", type));
			}, timeoutMs);
			timer.unref?.();
		}
		// Snapshot installs must run at the wire boundary, before the next event in the same stdout read.
		const onData = options?.onData;
		this.pending.set(id, { resolve: onData ? (data, bytes) => {
			try { onData(data, id, bytes); resolve(data); } catch (err) { reject(err); }
		} : resolve, reject, timer });
		try {
			this.writeLine(line);
		} catch (err) {
			this.pending.delete(id);
			clearTimeout(timer);
			reject(err instanceof Error ? err : new Error(errorMessage(err)));
		}
		return promise;
	}

	/** Raw inbound frame without response correlation (extension_ui_response, host_tool_update, ...). */
	sendFrame(frame: JsonRecord): void {
		this.writeFrame(frame);
	}

	sendUiResponse(response: UiResponse): void {
		this.writeFrame({ ...response, type: "extension_ui_response" });
	}

	/** Graceful shutdown: end stdin, wait up to 10 s, then SIGTERM. */
	async close(): Promise<RpcExitInfo | null> {
		if (this.closePromise) return this.closePromise;
		const proc = this.proc;
		if (!proc) return this.exitInfo;
		this.closing = true;
		const run = (async (): Promise<RpcExitInfo | null> => {
			try {
				proc.stdin.end();
			} catch {
				// stdin already closed
			}
			const exitedWithin = async (ms: number): Promise<boolean> => {
				const { promise, resolve } = Promise.withResolvers<boolean>();
				const timer = setTimeout(() => resolve(false), ms);
				timer.unref();
				try { return await Promise.race([proc.exited.then(() => true), promise]); }
				finally { clearTimeout(timer); }
			};
			const killTree = (signal: NodeJS.Signals): void => {
				if (process.platform !== "win32" && proc.pid > 0) {
					try {
						process.kill(-proc.pid, signal);
						return;
					} catch {
						// Process group already gone or unavailable; fall back to direct child.
					}
				}
				try { proc.kill(signal); } catch { /* already gone */ }
			};
			const groupAlive = (): boolean => {
				if (process.platform === "win32" || proc.pid <= 0) return false;
				try {
					process.kill(-proc.pid, 0);
					return true;
				} catch {
					return false;
				}
			};
			if (!await exitedWithin(10_000)) {
				this.forcedKill = true;
				this.log("warn", "omp did not exit within 10s after stdin EOF; sending SIGTERM");
				killTree("SIGTERM");
				if (!await exitedWithin(5_000)) {
					killTree("SIGKILL");
					await proc.exited;
				}
			}
			// Reap any orphaned descendants left in the session's process group (e.g. eval/GPU workers).
			if (groupAlive()) {
				killTree("SIGTERM");
				const deadline = Date.now() + 500;
				while (groupAlive() && Date.now() < deadline) await Bun.sleep(25);
				if (groupAlive()) killTree("SIGKILL");
			}
			return this.exitDone ? await this.exitDone : this.exitInfo;
		})();
		this.closePromise = run;
		return run;
	}

	// -- internals ------------------------------------------------------------

	private encodeFrame(frame: JsonRecord): string {
		const line = `${JSON.stringify(frame)}\n`;
		if (Buffer.byteLength(line) - 1 > this.maxInputBytes) throw new RpcError("Input exceeds the omp transport limit", "frame_too_large");
		return line;
	}

	private writeFrame(frame: JsonRecord): void {
		this.writeLine(this.encodeFrame(frame));
	}

	private writeLine(line: string): void {
		if (this.hasExited || !this.proc) throw new RpcError("omp process is not running", "process_exited");
		const proc = this.proc;
		proc.stdin.write(line);
		const flushed = proc.stdin.flush();
		if (typeof flushed !== "number") void flushed.catch(() => {
			if (!this.hasExited && !this.closing) proc.kill(); // a failed write breaks command correlation
		});
	}

	private async readStdout(): Promise<void> {
		const proc = this.proc;
		if (!proc) return;
		const reader = proc.stdout.getReader();
		this.stdoutReader = reader;
		let parts: Buffer[] = [], buffered = 0;
		try {
			while (!this.terminated) {
				const { done, value: chunk } = await reader.read();
				if (done || this.terminated) break;
				const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
				for (let pos = 0; pos < buf.length;) {
					if (this.terminated) return;
					const end = buf.indexOf(10, pos);
					const part = buf.subarray(pos, end < 0 ? buf.length : end);
					buffered += part.length;
					if (buffered >= this.maxPhysicalBytes) throw new RpcError("omp stdout frame exceeds physical limit");
					if (end < 0) { parts.push(part); break; }
					if (parts.length) {
						parts.push(part);
						this.processLine(Buffer.concat(parts, buffered));
						parts = [];
					} else this.processLine(part);
					buffered = 0;
					pos = end + 1;
				}
			}
			if (!this.terminated && (buffered || this.assembler.pending)) throw new RpcError("Incomplete RPC frame on stdout EOF");
		} catch (err) {
			if (!this.terminated) {
				this.log("error", `omp stdout transport failed: ${errorMessage(err)}`);
				proc.kill("SIGKILL"); // correlation is no longer possible; reject pending requests on exit
			}
		} finally {
			if (this.stdoutReader === reader) this.stdoutReader = null;
			try { reader.releaseLock(); } catch { /* cancelled */ }
		}
	}

	private async readStderr(): Promise<void> {
		const proc = this.proc;
		if (!proc) return;
		const reader = proc.stderr.getReader();
		this.stderrReader = reader;
		try {
			let tail = "";
			const decoder = new TextDecoder();
			while (!this.terminated) {
				const { done, value: chunk } = await reader.read();
				if (done || this.terminated) break;
				tail += decoder.decode(chunk, { stream: true });
				const lines = tail.split("\n");
				tail = lines.pop() ?? "";
				for (const line of lines) this.pushStderrLine(line);
			}
			if (tail) this.pushStderrLine(tail);
		} catch {
			// child gone
		} finally {
			if (this.stderrReader === reader) this.stderrReader = null;
			try { reader.releaseLock(); } catch { /* cancelled */ }
		}
	}

	private pushStderrLine(line: string): void {
		if (!line.trim()) return;
		this.stderrTail.push(line);
		if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
	}

	private processLine(bytes: Buffer): void {
		if (this.terminated || bytes.byteLength === 0) return;
		let frame: unknown;
		try {
			frame = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		} catch {
			this.assembler.interrupt();
			this.log("warn", `Skipping unparseable omp stdout line (${bytes.byteLength} bytes)`);
			return;
		}
		if (!isRecord(frame) || typeof frame.type !== "string") {
			this.assembler.interrupt();
			this.log("warn", "Skipping non-object omp frame");
			return;
		}
		if (frame.type === "rpc_chunk") {
			if (this.protocolVersion !== 2) throw new RpcError("rpc_chunk before v2 negotiation");
			const text = this.assembler.push(frame);
			if (text === null) return;
			const inner: unknown = JSON.parse(text);
			if (!isRecord(inner) || typeof inner.type !== "string" || inner.type === "rpc_chunk") throw new RpcError("Invalid reassembled frame");
			this.dispatch(inner as JsonRecord & { type: string }, frame.byteLength as number); // validated by the assembler
			return;
		}
		this.assembler.interrupt();
		this.dispatch(frame as JsonRecord & { type: string }, bytes.byteLength);
	}

	private dispatch(frame: JsonRecord & { type: string }, logicalBytes: number): void {
		if (this.terminated) return;
		switch (frame.type) {
			case "ready": {
				if (typeof frame.maxFrameBytes === "number" && frame.maxFrameBytes > 0) this.maxPhysicalBytes = Math.min(MAX_PHYSICAL_BYTES, frame.maxFrameBytes);
				this.readyResolve?.(frame as unknown as RpcReadyInfo);
				this.readyResolve = null;
				return;
			}
			case "response": {
				const id = typeof frame.id === "string" ? frame.id : undefined;
				const entry = id === undefined ? undefined : this.pending.get(id);
				if (!entry || id === undefined) {
					// Uncorrelated responses (e.g. parse failures) surface as frames.
					this.emitFrame(frame as OmpFrame);
					return;
				}
				this.pending.delete(id);
				clearTimeout(entry.timer);
				if (frame.success === true) entry.resolve(frame.data, logicalBytes);
				else if (frame.success === false) {
					const command = typeof frame.command === "string" ? frame.command : undefined;
					const code = typeof frame.code === "string" ? frame.code : undefined;
					entry.reject(new RpcError(typeof frame.error === "string" ? frame.error : "Command failed", code, command));
				} else entry.reject(new RpcError("Malformed RPC acknowledgement"));
				return;
			}
			case "host_tool_call": {
				void this.handleHostToolCall(frame);
				return;
			}
			case "host_tool_cancel": {
				const targetId = typeof frame.targetId === "string" ? frame.targetId : "";
				this.hostCalls.get(targetId)?.abort();
				return;
			}
			default:
				this.emitFrame(frame as OmpFrame);
		}
	}

	private emitFrame(frame: OmpFrame): void {
		for (const listener of this.frameListeners) {
			try {
				listener(frame);
			} catch (err) {
				this.log("error", `frame listener failed: ${errorMessage(err)}`);
			}
		}
	}

	private async handleHostToolCall(frame: JsonRecord): Promise<void> {
		const id = typeof frame.id === "string" ? frame.id : "";
		const toolName = typeof frame.toolName === "string" ? frame.toolName : "";
		const args = isRecord(frame.arguments) ? frame.arguments : {};
		const entry = this.hostTools.get(toolName);
		const respond = (result: unknown, isError: boolean) => {
			try {
				this.writeFrame(isError ? { type: "host_tool_result", id, result, isError: true } : { type: "host_tool_result", id, result });
			} catch {
				// process gone; nothing to deliver to
			}
		};
		if (!entry) {
			respond({ content: [{ type: "text", text: `Unknown host tool: ${toolName}` }] }, true);
			return;
		}
		const controller = new AbortController();
		this.hostCalls.set(id, controller);
		try {
			const result = await entry.handler(args, controller.signal);
			respond(this.normalizeHostResult(result), false);
		} catch (err) {
			respond({ content: [{ type: "text", text: errorMessage(err) }] }, true);
		} finally {
			this.hostCalls.delete(id);
		}
	}

	private normalizeHostResult(result: unknown): JsonRecord {
		if (isRecord(result) && "content" in result) return result;
		if (typeof result === "string") return { content: [{ type: "text", text: result }] };
		return { content: [{ type: "text", text: JSON.stringify(result ?? null) }] };
	}

	private finishExit(): RpcExitInfo {
		if (this.hasExited) return this.exitInfo ?? { code: this.proc?.exitCode ?? null, stderrTail: this.stderrTail.join("\n") };
		this.hasExited = true;
		const code = this.proc?.exitCode ?? null;
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(new RpcError(`omp process exited (code ${code})`, "process_exited"));
		}
		this.pending.clear();
		for (const [, controller] of this.hostCalls) controller.abort();
		this.hostCalls.clear();
		const info: RpcExitInfo = {
			code,
			stderrTail: this.stderrTail.join("\n"),
			...(this.forcedKill ? { forced: true } : {}),
		};
		this.exitInfo = info;
		if (!this.closing && code !== 0) this.log("warn", `omp exited unexpectedly with code ${code}`);
		for (const listener of this.exitListeners) {
			try {
				listener(info);
			} catch (err) {
				this.log("error", `exit listener failed: ${errorMessage(err)}`);
			}
		}
		return info;
	}
}
