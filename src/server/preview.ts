// Serialize headless LibreOffice conversions and atomically publish their versioned PDFs.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readdir, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";

type Container = "zip" | "ole" | "rtf";

/** Formats LibreOffice converts faithfully (slides, word processing, spreadsheets), by the container their bytes must be in. */
export const OFFICE_EXTENSIONS: Record<string, Container> = {
	".pptx": "zip", ".ppsx": "zip", ".odp": "zip", ".docx": "zip", ".odt": "zip", ".xlsx": "zip", ".ods": "zip",
	".ppt": "ole", ".pps": "ole", ".doc": "ole", ".xls": "ole",
	".rtf": "rtf",
};

const SIGNATURES: Record<Container, number[]> = {
	zip: [0x50, 0x4b, 0x03, 0x04],
	ole: [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1],
	rtf: [0x7b, 0x5c, 0x72, 0x74, 0x66], // {\rtf
};

/** LibreOffice imports bytes it cannot place as plain text: a damaged deck would otherwise preview as pages of noise. */
export function hasOfficeSignature(ext: string, head: Uint8Array): boolean {
	const container = OFFICE_EXTENSIONS[ext];
	return container !== undefined && SIGNATURES[container].every((byte, i) => head[i] === byte);
}

export const MAX_PREVIEW_INPUT_BYTES = 200 * 1024 * 1024;
const CONVERT_TIMEOUT_MS = 3 * 60_000;
const CACHE_MAX_FILES = 200;

export class PreviewError extends Error {
	constructor(readonly status: number, message: string) { super(message); }
}

function missing(err: unknown): boolean {
	return err instanceof Error && "code" in err && err.code === "ENOENT";
}

/** Drain both pipes even for noisy imports; only the tail is useful in an HTTP error. */
async function diagnosticTail(stream: ReadableStream<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder();
	let tail = "";
	for await (const chunk of stream) tail = (tail + decoder.decode(chunk.subarray(-4096), { stream: true })).slice(-4096);
	return (tail + decoder.decode()).trim();
}

export class DocumentPreviews {
	private queue: Promise<void> = Promise.resolve();
	private readonly inflight = new Map<string, { run: Promise<void>; readers: Set<AbortSignal | undefined> }>();
	private readonly shutdown = new AbortController();

	constructor(private readonly dir: string, private readonly soffice = Bun.which("soffice"), private readonly timeoutMs = CONVERT_TIMEOUT_MS) {}

	/** Each reader gets an open inode, not a path that pruning could unlink before Bun streams it. */
	async pdfFor(path: string, size: number, mtimeMs: number, signal?: AbortSignal): Promise<FileHandle> {
		const key = createHash("sha256").update(`${path}\0${size}\0${mtimeMs}`).digest("hex");
		const out = join(this.dir, `${key}.pdf`);
		for (;;) {
			this.shutdown.signal.throwIfAborted();
			signal?.throwIfAborted();
			try { return await open(out, "r"); }
			catch (err) { if (!missing(err)) throw err; }
			let job = this.inflight.get(key);
			if (!job) {
				const readers = new Set<AbortSignal | undefined>();
				const run = this.queue.then(async () => {
					// Finish an active conversion for the cache, but skip abandoned queued work.
					for (const reader of readers) if (!reader?.aborted) return this.convert(path, size, mtimeMs, out);
				}).finally(() => this.inflight.delete(key));
				job = { run, readers };
				this.inflight.set(key, job);
				this.queue = run.catch(() => {});
			}
			job.readers.add(signal);
			await job.run;
		}
	}

	async stop(): Promise<void> {
		this.shutdown.abort(new PreviewError(503, "Document preview server is stopping."));
		await this.queue;
	}

	private async convert(path: string, size: number, mtimeMs: number, out: string): Promise<void> {
		const { signal } = this.shutdown;
		signal.throwIfAborted();
		const checkSource = async () => {
			const current = await stat(path).catch(err => { if (!missing(err)) throw err; });
			if (!current || current.size !== size || current.mtimeMs !== mtimeMs) {
				throw new PreviewError(409, `${basename(path)} changed during preview. Reopen it to read the new version.`);
			}
		};
		if (!this.soffice) throw new PreviewError(503, "LibreOffice (soffice) is not installed on the server, so this document cannot be previewed.");
		await mkdir(this.dir, { recursive: true, mode: 0o700 });
		const work = await mkdtemp(join(this.dir, "convert-"));
		try {
			await checkSource();
			signal.throwIfAborted();
			const proc = Bun.spawn({
				cmd: [
					this.soffice,
					`-env:UserInstallation=${pathToFileURL(join(work, "profile")).href}`,
					"--headless", "--norestore", "--convert-to", "pdf", "--outdir", work, path,
				],
				// On Unix soffice launches oosplash, which starts soffice.bin in the same process group.
				detached: process.platform !== "win32",
				stdin: "ignore", stdout: "pipe", stderr: "pipe",
			});
			const kill = () => {
				if (process.platform === "win32") { proc.kill("SIGKILL"); return; }
				try { process.kill(-proc.pid, "SIGKILL"); }
				catch (err) { if (!(err instanceof Error && "code" in err && err.code === "ESRCH")) throw err; }
			};
			let expired = false;
			const timer = setTimeout(() => { expired = true; kill(); }, this.timeoutMs);
			signal.addEventListener("abort", kill, { once: true });
			const [code, stdout, stderr] = await Promise.all([proc.exited, diagnosticTail(proc.stdout), diagnosticTail(proc.stderr)])
				.catch(async err => { kill(); await proc.exited; throw err; })
				.finally(() => { clearTimeout(timer); signal.removeEventListener("abort", kill); });
			signal.throwIfAborted();
			if (expired) throw new PreviewError(504, `LibreOffice timed out converting ${basename(path)}.`);
			await checkSource();
			const produced = join(work, `${basename(path, extname(path))}.pdf`);
			const output = await stat(produced).catch(err => { if (!missing(err)) throw err; });
			if (code !== 0 || !output?.isFile() || output.size === 0) {
				const detail = (stderr || stdout).split("\n").slice(-3).join(" ");
				throw new PreviewError(code === 0 ? 422 : 500, `LibreOffice could not convert ${basename(path)}: ${detail || `exited with code ${code}`}`);
			}
			await rename(produced, out);
		} finally {
			await rm(work, { recursive: true, force: true });
		}
		await this.prune(out);
	}

	/** Keeps the newest conversions only. */
	private async prune(newest: string): Promise<void> {
		try {
			const names = (await readdir(this.dir)).filter(name => name.endsWith(".pdf") && name !== basename(newest));
			if (names.length < CACHE_MAX_FILES) return;
			const dated = await Promise.all(names.map(async name => ({ name, at: (await stat(join(this.dir, name))).mtimeMs })));
			dated.sort((a, b) => a.at - b.at);
			await Promise.all(dated.slice(0, dated.length + 1 - CACHE_MAX_FILES).map(({ name }) => rm(join(this.dir, name), { force: true })));
		} catch {
			// A failed prune only leaves extra cache files behind.
		}
	}
}
