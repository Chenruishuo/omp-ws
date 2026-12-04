// `/api/fs/*` and `/api/git/*` handlers. No shell: git runs via Bun.spawn argv.
import { readdir, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import type { DirEntry, DirListing, FileContent, GitDiff, GitStatus } from "../shared/protocol.ts";
import { CANVAS_CSP } from "./canvas.ts";
import { expandHome } from "./hub.ts";

const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_BYTES = 4 * 1024 * 1024;

const IMAGE_EXTENSIONS: Record<string, true> = {
	".png": true,
	".jpg": true,
	".jpeg": true,
	".gif": true,
	".webp": true,
	".bmp": true,
	".ico": true,
	".avif": true,
	".svg": true,
};

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
	".ts": "typescript",
	".tsx": "typescript",
	".mts": "typescript",
	".cts": "typescript",
	".js": "javascript",
	".jsx": "javascript",
	".mjs": "javascript",
	".cjs": "javascript",
	".py": "python",
	".rb": "ruby",
	".rs": "rust",
	".go": "go",
	".java": "java",
	".kt": "kotlin",
	".c": "c",
	".h": "c",
	".cc": "cpp",
	".cpp": "cpp",
	".hpp": "cpp",
	".cs": "csharp",
	".php": "php",
	".swift": "swift",
	".sh": "bash",
	".bash": "bash",
	".zsh": "bash",
	".fish": "bash",
	".json": "json",
	".jsonl": "json",
	".yml": "yaml",
	".yaml": "yaml",
	".toml": "ini",
	".ini": "ini",
	".cfg": "ini",
	".xml": "xml",
	".html": "xml",
	".htm": "xml",
	".svg": "xml",
	".css": "css",
	".scss": "scss",
	".less": "less",
	".md": "markdown",
	".markdown": "markdown",
	".sql": "sql",
	".proto": "protobuf",
	".diff": "diff",
	".patch": "diff",
	".dockerfile": "dockerfile",
	".lua": "lua",
	".r": "r",
	".pl": "perl",
	".vim": "vim",
	".tex": "latex",
};

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function errorResponse(message: string, status: number): Response {
	return json({ error: message }, status);
}

/** `~` expansion + absolute-path requirement shared by fs/git routes. */
function resolveAbsolute(raw: string | null): string | Response {
	if (raw === null || raw === "") return errorResponse("Missing path", 400);
	const path = expandHome(raw);
	if (!path.startsWith("/")) return errorResponse("Path must be absolute (or ~-relative)", 400);
	return path;
}

export async function handleFsList(rawPath: string | null): Promise<Response> {
	const path = resolveAbsolute(rawPath);
	if (path instanceof Response) return path;
	let names: { name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }[];
	try {
		names = await readdir(path, { withFileTypes: true });
	} catch (err) {
		return errorResponse(err instanceof Error ? err.message : String(err), 404);
	}
	const entries: DirEntry[] = await Promise.all(
		names.map(async dirent => {
			const kind: DirEntry["kind"] = dirent.isDirectory() ? "dir" : dirent.isFile() ? "file" : dirent.isSymbolicLink() ? "symlink" : "other";
			const st = await stat(join(path, dirent.name)).catch(() => null);
			return { name: dirent.name, kind, size: st?.size ?? 0, mtimeMs: st?.mtimeMs ?? 0 };
		}),
	);
	entries.sort((a, b) => {
		const aDir = a.kind === "dir" ? 0 : 1;
		const bDir = b.kind === "dir" ? 0 : 1;
		return aDir !== bDir ? aDir - bDir : a.name.localeCompare(b.name);
	});
	const listing: DirListing = { path, entries };
	return json(listing);
}

export async function handleFsRead(rawPath: string | null): Promise<Response> {
	const path = resolveAbsolute(rawPath);
	if (path instanceof Response) return path;
	const st = await stat(path).catch(() => null);
	if (!st || !st.isFile()) return errorResponse(`Not a file: ${path}`, 404);
	const ext = extname(path).toLowerCase();
	const base: FileContent = { path, size: st.size, mtimeMs: st.mtimeMs, kind: "text" };
	if (IMAGE_EXTENSIONS[ext]) return json({ ...base, kind: "image" });
	const file = Bun.file(path);
	const bytes = new Uint8Array(await file.slice(0, Math.min(st.size, MAX_TEXT_BYTES)).arrayBuffer());
	const sniff = bytes.subarray(0, 8192);
	if (sniff.includes(0)) return json({ ...base, kind: "binary" });
	const content: FileContent = { ...base, text: new TextDecoder().decode(bytes) };
	if (st.size > MAX_TEXT_BYTES) content.truncated = true;
	const language = LANGUAGE_BY_EXTENSION[ext];
	if (language !== undefined) content.language = language;
	return json(content);
}

export async function handleFsRaw(rawPath: string | null, render: boolean): Promise<Response> {
	const path = resolveAbsolute(rawPath);
	if (path instanceof Response) return path;
	const file = Bun.file(path);
	const st = await stat(path).catch(() => null);
	if (!st || !st.isFile()) return errorResponse(`Not a file: ${path}`, 404);
	const headers: Record<string, string> = { "X-Content-Type-Options": "nosniff" };
	const guessed = file.type && file.type.length > 0 ? file.type : "application/octet-stream";
	const isMarkup = /^(text\/html|image\/svg|application\/xhtml)/.test(guessed);
	if (isMarkup && !render) {
		headers["Content-Type"] = "text/plain; charset=utf-8";
	} else {
		headers["Content-Type"] = guessed;
		if (isMarkup) headers["Content-Security-Policy"] = CANVAS_CSP;
	}
	return new Response(file, { headers });
}

// -- git ---------------------------------------------------------------------

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	const proc = Bun.spawn({ cmd: ["git", "-C", cwd, ...args], stdout: "pipe", stderr: "pipe", stdin: "ignore" });
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const code = await proc.exited;
	return { ok: code === 0, stdout, stderr };
}

export async function handleGitStatus(rawCwd: string | null): Promise<Response> {
	const cwd = resolveAbsolute(rawCwd);
	if (cwd instanceof Response) return cwd;
	const root = await git(cwd, ["rev-parse", "--show-toplevel"]);
	if (!root.ok) return errorResponse("Not a git repository", 404);
	const status: GitStatus = { root: root.stdout.trim(), files: [] };
	const branch = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
	if (branch.ok) status.branch = branch.stdout.trim();
	const head = await git(cwd, ["rev-parse", "HEAD"]);
	if (head.ok) status.head = head.stdout.trim();
	const porcelain = await git(cwd, ["status", "--porcelain"]);
	if (porcelain.ok) {
		for (const line of porcelain.stdout.split("\n")) {
			if (line.length < 4) continue;
			status.files.push({ index: line[0] ?? " ", worktree: line[1] ?? " ", path: line.slice(3) });
		}
	}
	return json(status);
}

export async function handleGitDiff(rawCwd: string | null, rev: string | null, path: string | null): Promise<Response> {
	const cwd = resolveAbsolute(rawCwd);
	if (cwd instanceof Response) return cwd;
	const root = await git(cwd, ["rev-parse", "--show-toplevel"]);
	if (!root.ok) return errorResponse("Not a git repository", 404);
	const target = rev === null || rev === "" ? "HEAD" : rev;
	let args: string[];
	let label: string;
	if (target.includes("..")) {
		args = ["diff", target];
		label = target;
	} else if (target === "HEAD") {
		args = ["diff", "HEAD"];
		label = "HEAD..worktree";
	} else {
		args = ["show", "--format=", "--patch", target];
		label = `${target}^..${target}`;
	}
	if (path !== null && path !== "") args.push("--", path);
	const result = await git(cwd, args);
	if (!result.ok) return errorResponse(result.stderr.trim() || "git diff failed", 400);
	let diff = result.stdout;
	let truncated = false;
	if (diff.length > MAX_DIFF_BYTES) {
		diff = diff.slice(0, MAX_DIFF_BYTES);
		truncated = true;
	}
	const payload: GitDiff = { root: root.stdout.trim(), diff, label };
	if (truncated) payload.truncated = true;
	return json(payload);
}
