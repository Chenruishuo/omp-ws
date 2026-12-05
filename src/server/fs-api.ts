// `/api/fs/*` and `/api/git/*` handlers. No shell: git runs via Bun.spawn argv.
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { DirEntry, DirListing, DirSuggestResponse, FileContent, GitDiff, GitStatus } from "../shared/protocol.ts";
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

/** Fast directory-only suggestions for the new-session path picker (avoids stat() on regular files). */
export async function handleFsDirs(rawPath: string | null, limitRaw: string | null = null): Promise<Response> {
	if (rawPath === null || rawPath === "") return errorResponse("Missing path", 400);
	const rawTrailingSlash = rawPath.length > 1 && rawPath.endsWith("/");
	const dotFilter = !rawTrailingSlash && (rawPath === "/." || rawPath === "~/." || rawPath.endsWith("/."));
	const expandedRaw = expandHome(dotFilter && rawPath === "~/." ? "~" : rawPath);
	if (!expandedRaw.startsWith("/")) return errorResponse("Path must be absolute (or ~-relative)", 400);
	const expanded = expandedRaw.replace(/\/+/g, "/");
	const limit = Math.max(1, Math.min(Number(limitRaw) || 50, 200));
	const trailingSlash = expanded.length > 1 && expanded.endsWith("/");
	const clean = trailingSlash ? expanded.slice(0, -1) : expanded;
	const st = dotFilter ? null : await stat(clean).catch(() => null);
	const isDir = !dotFilter && !!st?.isDirectory();
	const base = dotFilter
		? (rawPath === "~/." ? clean : (clean.slice(0, -2) || "/"))
		: isDir
			? clean
			: dirname(clean);
	const prefix = dotFilter ? "." : isDir ? "" : basename(clean);
	const showHidden = prefix.startsWith(".");
	let dirents: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[];
	try {
		dirents = await readdir(base, { withFileTypes: true });
	} catch (err) {
		return errorResponse(err instanceof Error ? err.message : String(err), 404);
	}
	const needle = prefix.toLowerCase();
	const matched: { name: string; path: string; exactPrefix: boolean; hidden: boolean }[] = [];
	const symlinks: { name: string; exactPrefix: boolean; hidden: boolean }[] = [];
	for (const d of dirents) {
		const hidden = d.name.startsWith(".");
		if (hidden && !showHidden) continue;
		const lower = d.name.toLowerCase();
		if (needle && !lower.includes(needle)) continue;
		const exactPrefix = !needle || lower.startsWith(needle);
		if (d.isDirectory()) {
			matched.push({ name: d.name, path: base === "/" ? `/${d.name}` : `${base}/${d.name}`, exactPrefix, hidden });
		} else if (d.isSymbolicLink()) {
			symlinks.push({ name: d.name, exactPrefix, hidden });
		}
	}
	const SYMLINK_BATCH = 32;
	for (let i = 0; i < symlinks.length; i += SYMLINK_BATCH) {
		const batch = symlinks.slice(i, i + SYMLINK_BATCH);
		const resolved = await Promise.all(
			batch.map(async s => {
				const full = base === "/" ? `/${s.name}` : `${base}/${s.name}`;
				const target = await stat(full).catch(() => null);
				return target?.isDirectory() ? { name: s.name, path: full, exactPrefix: s.exactPrefix, hidden: s.hidden } : null;
			}),
		);
		for (const item of resolved) if (item) matched.push(item);
	}
	matched.sort((a, b) => {
		if (a.exactPrefix !== b.exactPrefix) return a.exactPrefix ? -1 : 1;
		if (a.hidden !== b.hidden) return a.hidden ? 1 : -1;
		return a.name.localeCompare(b.name);
	});
	const parent = base !== "/" ? dirname(base) : undefined;
	const result: DirSuggestResponse = {
		base,
		resolved: clean,
		isDir,
		...(parent !== undefined ? { parent } : {}),
		dirs: matched.slice(0, limit).map(({ name, path }) => ({ name, path })),
	};
	return json(result);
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

export async function handleFsRaw(rawPath: string | null, render: boolean, download = false): Promise<Response> {
	const path = resolveAbsolute(rawPath);
	if (path instanceof Response) return path;
	const file = Bun.file(path);
	const st = await stat(path).catch(() => null);
	if (!st || !st.isFile()) return errorResponse(`Not a file: ${path}`, 404);
	const headers: Record<string, string> = { "X-Content-Type-Options": "nosniff", "Content-Security-Policy": CANVAS_CSP };
	const guessed = file.type && file.type.length > 0 ? file.type : "application/octet-stream";
	if (download) {
		// Attachment: original bytes and type; the browser saves instead of rendering.
		headers["Content-Type"] = guessed;
		const name = encodeURIComponent(basename(path)).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
		headers["Content-Disposition"] = `attachment; filename*=UTF-8''${name}`;
		return new Response(file, { headers });
	}
	const isMarkup = /^(text\/html|image\/svg|application\/xhtml)/.test(guessed);
	if (isMarkup && !render) {
		headers["Content-Type"] = "text/plain; charset=utf-8";
	} else {
		headers["Content-Type"] = guessed;
	}
	return new Response(file, { headers });
}

// -- git ---------------------------------------------------------------------

async function git(cwd: string, args: string[], limit?: number): Promise<{ ok: boolean; stdout: string; stderr: string; truncated: boolean }> {
	const proc = Bun.spawn({ cmd: ["git", "-C", cwd, ...args], stdout: "pipe", stderr: "pipe", stdin: "ignore" });
	let truncated = false;
	const readOutput = async () => {
		if (limit === undefined) return new Response(proc.stdout).text();
		const decoder = new TextDecoder();
		let left = limit, text = "";
		for await (const bytes of proc.stdout) {
			if (bytes.byteLength > left) truncated = true;
			if (!left) continue;
			const kept = bytes.byteLength > left ? bytes.subarray(0, left) : bytes;
			text += decoder.decode(kept, { stream: true });
			left -= kept.byteLength;
		}
		return truncated ? text : text + decoder.decode();
	};
	const [stdout, stderr] = await Promise.all([readOutput(), new Response(proc.stderr).text()]);
	const code = await proc.exited;
	return { ok: code === 0, stdout, stderr, truncated };
}

export async function handleGitStatus(rawCwd: string | null): Promise<Response> {
	const cwd = resolveAbsolute(rawCwd);
	if (cwd instanceof Response) return cwd;
	const root = await git(cwd, ["rev-parse", "--show-toplevel"]);
	if (!root.ok) return errorResponse("Not a git repository", 404);
	const status: GitStatus = { root: root.stdout.trim(), files: [] };
	const [branch, head, porcelain] = await Promise.all([
		git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
		git(cwd, ["rev-parse", "HEAD"]),
		git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
	]);
	if (branch.ok) status.branch = branch.stdout.trim();
	if (head.ok) status.head = head.stdout.trim();
	if (!porcelain.ok) return errorResponse(porcelain.stderr.trim() || "git status failed", 400);
	{
		const records = porcelain.stdout.split("\0");
		for (let i = 0; i < records.length; i++) {
			const line = records[i]!;
			if (line.length < 4) continue;
			const index = line[0]!, worktree = line[1]!;
			status.files.push({ index, worktree, path: line.slice(3) });
			if (/[RC]/.test(index + worktree)) i++; // -z emits the original name after the destination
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
	if (target.startsWith("-")) return errorResponse("Invalid revision", 400);
	let args: string[];
	let label: string;
	if (target.includes("..")) {
		args = ["diff", "--no-ext-diff", "--no-textconv", target];
		label = target;
	} else if (target === "HEAD") {
		args = ["diff", "--no-ext-diff", "--no-textconv", "HEAD"];
		label = "HEAD..worktree";
	} else {
		args = ["show", "--no-ext-diff", "--no-textconv", "--format=", "--patch", target];
		label = `${target}^..${target}`;
	}
	args.push("--");
	if (path !== null && path !== "") args.push(path);
	const result = await git(cwd, args, MAX_DIFF_BYTES);
	if (!result.ok) return errorResponse(result.stderr.trim() || "git diff failed", 400);
	const payload: GitDiff = { root: root.stdout.trim(), diff: result.stdout, label };
	if (result.truncated) payload.truncated = true;
	return json(payload);
}
