// `/api/fs/*`, `/api/git/*`, and session upload handlers. No shell: git runs via Bun.spawn argv.
import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { chmod, mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import {
	MAX_UPLOAD_BYTES,
	type DirEntry,
	type DirListing,
	type DirSuggestResponse,
	type FileContent,
	type FileSearchEntry,
	type FileSearchResponse,
	type GitDiff,
	type GitStatus,
	type UploadedFileInfo,
} from "../shared/protocol.ts";
import { CANVAS_CSP } from "./canvas.ts";
import { expandHome } from "./paths.ts";
import { type DocumentPreviews, hasOfficeSignature, MAX_PREVIEW_INPUT_BYTES, OFFICE_EXTENSIONS, PreviewError } from "./preview.ts";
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

/** Create a single child directory under an existing parent (no recursive mkdir, no clobbering). */
export async function handleFsMkdir(parentRaw: unknown, nameRaw: unknown): Promise<Response> {
	if (typeof parentRaw !== "string") return errorResponse("Missing parent path", 400);
	const parent = resolveAbsolute(parentRaw);
	if (parent instanceof Response) return parent;
	if (typeof nameRaw !== "string" || !nameRaw.trim()) return errorResponse("Missing folder name", 400);
	if (nameRaw === "." || nameRaw === ".." || nameRaw.includes("/") || nameRaw.includes("\0")) {
		return errorResponse("Folder name must be a single path segment", 400);
	}
	try {
		// Resolve symlinks before '..', just as readdir does in the browser.
		const base = await realpath(parent);
		if (!(await stat(base)).isDirectory()) return errorResponse(`Parent is not a directory: ${parent}`, 400);
		const target = join(base, nameRaw);
		await mkdir(target);
		return json({ path: target }, 201);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code === "EEXIST") return errorResponse(`Already exists: ${nameRaw}`, 409);
		if (code === "ENOENT" || code === "ENOTDIR") return errorResponse(`Parent folder not found: ${parent}`, 404);
		if (code === "EACCES" || code === "EPERM") return errorResponse(`Permission denied: ${parent}`, 403);
		if (code === "ENAMETOOLONG") return errorResponse("Folder name too long", 400);
		return errorResponse(err instanceof Error ? err.message : String(err), 500);
	}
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
	if (ext === ".pdf") return json({ ...base, kind: "pdf" });
	if (OFFICE_EXTENSIONS[ext]) return json({ ...base, kind: "document" });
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

/** An office document rendered to PDF (`FileContent.kind === "document"`). */
export async function handleFsPreview(rawPath: string | null, previews: DocumentPreviews, signal?: AbortSignal): Promise<Response> {
	const path = resolveAbsolute(rawPath);
	if (path instanceof Response) return path;
	let st: Stats;
	try {
		// Type, version, size, and signature must describe the same inode. Don't block opening a FIFO.
		await using input = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
		st = await input.stat();
		if (!st.isFile()) return errorResponse(`Not a file: ${path}`, 404);
		const ext = extname(path).toLowerCase();
		if (!OFFICE_EXTENSIONS[ext]) return errorResponse(`No document preview for ${basename(path)}`, 415);
		if (st.size > MAX_PREVIEW_INPUT_BYTES) return errorResponse(`${basename(path)} is too large to preview (${Math.round(st.size / 1048576)} MB)`, 413);
		const head = new Uint8Array(8);
		const { bytesRead } = await input.read(head, 0, head.length, 0);
		if (!hasOfficeSignature(ext, head.subarray(0, bytesRead))) return errorResponse(`${basename(path)} is damaged or is not really a ${ext} file.`, 422);
	} catch (err) {
		if (err instanceof Error && "code" in err) {
			if (err.code === "ENOENT" || err.code === "ENOTDIR") return errorResponse(`Not a file: ${path}`, 404);
			if (err.code === "EACCES" || err.code === "EPERM") return errorResponse(`Permission denied: ${path}`, 403);
		}
		throw err;
	}
	try {
		const pdf = await previews.pdfFor(path, st.size, st.mtimeMs, signal);
		if (signal?.aborted) { await pdf.close(); return new Response(null, { status: 204 }); }
		// Bun returns a native web stream; @types/node and lib.dom disagree on its BYOB overloads.
		const size = Bun.file(pdf.fd).size;
		return new Response(pdf.readableWebStream({ autoClose: true }) as unknown as ReadableStream<Uint8Array>, {
			headers: { "Content-Type": "application/pdf", "Content-Length": String(size), "X-Content-Type-Options": "nosniff", "Content-Security-Policy": CANVAS_CSP },
		});
	} catch (err) {
		if (signal?.aborted) return new Response(null, { status: 204 });
		if (err instanceof PreviewError) return errorResponse(err.message, err.status);
		throw err;
	}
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

// -- workspace file search (`@` autocomplete) ---------------------------------

const SEARCH_SKIP_DIRS: Record<string, true> = {
	".git": true,
	node_modules: true,
	dist: true,
	build: true,
	".next": true,
	".nuxt": true,
	".cache": true,
	__pycache__: true,
	".venv": true,
	venv: true,
	target: true,
	".turbo": true,
	".pytest_cache": true,
	".mypy_cache": true,
};
const SEARCH_MAX_ENTRIES = 4000;
const SEARCH_MAX_MS = 160;
const SEARCH_CACHE_TTL_MS = 10_000;
const SEARCH_CACHE_MAX_CWDS = 16;

interface SearchCacheEntry {
	at: number;
	entries: FileSearchEntry[];
	truncated: boolean;
}
const searchCache = new Map<string, SearchCacheEntry>();

async function collectWorkspaceFiles(cwd: string, includeHidden: boolean): Promise<SearchCacheEntry> {
	const cacheKey = `${cwd}\0${includeHidden ? "1" : "0"}`;
	const cached = searchCache.get(cacheKey);
	if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL_MS) {
		// Refresh LRU order.
		searchCache.delete(cacheKey);
		searchCache.set(cacheKey, cached);
		return cached;
	}

	const entries: FileSearchEntry[] = [];
	let truncated = false;
	const deadline = Date.now() + SEARCH_MAX_MS;
	// BFS so shallow/top-level files always appear first even in giant repositories.
	const queue: string[] = [""];
	while (queue.length > 0) {
		if (entries.length >= SEARCH_MAX_ENTRIES || Date.now() > deadline) {
			truncated = true;
			break;
		}
		const relDir = queue.shift()!;
		const absDir = relDir ? join(cwd, relDir) : cwd;
		let dirents: { name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }[];
		try {
			dirents = await readdir(absDir, { withFileTypes: true });
		} catch {
			continue;
		}
		dirents.sort((a, b) => a.name.localeCompare(b.name));
		for (const d of dirents) {
			if (entries.length >= SEARCH_MAX_ENTRIES) {
				truncated = true;
				break;
			}
			if (!includeHidden && d.name.startsWith(".")) continue;
			if (d.isDirectory() && Object.hasOwn(SEARCH_SKIP_DIRS, d.name)) continue;
			const rel = relDir ? `${relDir}/${d.name}` : d.name;
			if (d.isDirectory()) {
				entries.push({ path: `${rel}/`, kind: "dir" });
				queue.push(rel);
			} else if (d.isFile() || d.isSymbolicLink()) {
				entries.push({ path: rel, kind: "file" });
			}
		}
	}

	const result: SearchCacheEntry = { at: Date.now(), entries, truncated };
	if (searchCache.size >= SEARCH_CACHE_MAX_CWDS) {
		const oldest = searchCache.keys().next().value;
		if (oldest !== undefined) searchCache.delete(oldest);
	}
	searchCache.set(cacheKey, result);
	return result;
}

/** Higher score = better match; -1 = no match. */
function scoreFileMatch(entry: FileSearchEntry, queryLower: string): number {
	if (!queryLower) {
		const depth = entry.path.split("/").length - (entry.kind === "dir" ? 1 : 0);
		return (entry.kind === "dir" ? 200 : 100) - depth * 20;
	}
	const pathLower = entry.path.toLowerCase();
	const trimmed = entry.kind === "dir" ? pathLower.slice(0, -1) : pathLower;
	const base = trimmed.slice(trimmed.lastIndexOf("/") + 1);

	if (trimmed === queryLower || base === queryLower) return 1000;
	if (base.startsWith(queryLower)) return 850 - trimmed.length * 0.1;
	if (pathLower.startsWith(queryLower)) return 800 - trimmed.length * 0.1;
	const baseIdx = base.indexOf(queryLower);
	if (baseIdx >= 0) return 700 - baseIdx - trimmed.length * 0.1;
	const pathIdx = pathLower.indexOf(queryLower);
	if (pathIdx >= 0) return 600 - pathIdx * 0.5 - trimmed.length * 0.1;

	// Fuzzy subsequence match with word/segment boundary bonus.
	let qi = 0;
	let score = 300;
	let consecutive = 0;
	for (let i = 0; i < pathLower.length && qi < queryLower.length; i++) {
		if (pathLower[i] === queryLower[qi]) {
			const prev = i === 0 ? "/" : pathLower[i - 1]!;
			if (prev === "/" || prev === "-" || prev === "_" || prev === ".") score += 18;
			score += consecutive * 6;
			consecutive++;
			qi++;
		} else {
			consecutive = 0;
		}
	}
	if (qi !== queryLower.length) return -1;
	return score - trimmed.length * 0.2;
}

export async function handleFsSearch(rawCwd: string | null, rawQuery: string | null, limitRaw: string | null = null): Promise<Response> {
	const cwd = resolveAbsolute(rawCwd);
	if (cwd instanceof Response) return cwd;
	const st = await stat(cwd).catch(() => null);
	if (!st?.isDirectory()) return errorResponse("Not a directory", 404);
	const query = (rawQuery ?? "").trim();
	const limit = Math.max(1, Math.min(Number(limitRaw) || 25, 100));
	const includeHidden = query.startsWith(".") || query.includes("/.");
	const scanned = await collectWorkspaceFiles(cwd, includeHidden);
	const queryLower = query.toLowerCase();

	const ranked: { entry: FileSearchEntry; score: number }[] = [];
	for (const entry of scanned.entries) {
		const score = scoreFileMatch(entry, queryLower);
		if (score >= 0) ranked.push({ entry, score });
	}
	ranked.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.entry.path.localeCompare(b.entry.path)));
	const payload: FileSearchResponse = {
		cwd,
		query,
		entries: ranked.slice(0, limit).map(r => r.entry),
		truncated: scanned.truncated || ranked.length > limit,
	};
	return json(payload);
}

// -- session file uploads -----------------------------------------------------

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

function sanitizeUploadName(rawHeader: string | null): { display: string; safe: string } {
	let decoded = "upload.bin";
	if (rawHeader) {
		try { decoded = decodeURIComponent(rawHeader); }
		catch { decoded = rawHeader; }
	}
	// Keep only the final path segment and strip control chars.
	const base = basename(decoded.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f]/g, "").trim();
	const display = base && base !== "." && base !== ".." ? base : "upload.bin";
	const ext = extname(display).replace(/[^A-Za-z0-9.]/g, "").slice(0, 16);
	const stemRaw = ext ? display.slice(0, -extname(display).length) : display;
	const stem = stemRaw
		.replace(/^\.+/, "")
		.replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, 80) || "file";
	return { display, safe: `${stem}${ext}` };
}

export async function handleSessionUpload(stateDir: string, sessionId: string, req: Request): Promise<Response> {
	if (!SAFE_SESSION_ID.test(sessionId)) return errorResponse("Invalid session id", 400);
	const contentLength = Number(req.headers.get("content-length"));
	if (Number.isFinite(contentLength) && contentLength > MAX_UPLOAD_BYTES) {
		return errorResponse(`File exceeds the ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MiB upload limit`, 413);
	}
	const buf = await req.arrayBuffer();
	if (buf.byteLength > MAX_UPLOAD_BYTES) {
		return errorResponse(`File exceeds the ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MiB upload limit`, 413);
	}
	const { display, safe } = sanitizeUploadName(req.headers.get("x-upload-filename"));
	const mimeRaw = req.headers.get("x-upload-mime")?.trim();
	const dir = join(stateDir, "uploads", sessionId);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const unique = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}-${safe}`;
	const dest = join(dir, unique);
	await Bun.write(dest, buf);
	await chmod(dest, 0o600).catch(() => {});
	const info: UploadedFileInfo = {
		name: display,
		path: dest,
		size: buf.byteLength,
		...(mimeRaw ? { mimeType: mimeRaw } : {}),
	};
	return json(info, 201);
}
