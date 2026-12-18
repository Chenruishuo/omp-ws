// Pure link-target parser for rendered Markdown (chat + Markdown preview).
// Understands http(s), diff:…, file://…, absolute and cwd-relative paths with
// optional line specs (`:42`, `:10-20`, `#L10`, `#L10-L20`).

export type LinkTarget =
	| { kind: "external"; href: string }
	| { kind: "diff"; rev: string; path?: string }
	| { kind: "file"; path: string; fallbackPath?: string; line?: number; endLine?: number };

/** Joins and normalizes a possibly relative POSIX path against `base`. */
export function resolvePath(base: string, path: string): string {
	const joined = path.startsWith("/") ? path : `${base.replace(/\/+$/, "")}/${path}`;
	const out: string[] = [];
	for (const part of joined.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") out.pop();
		else out.push(part);
	}
	return `/${out.join("/")}`;
}

interface LineSpec {
	rest: string;
	line?: number;
	endLine?: number;
}

/** Strips a trailing line spec (`#L10-L20`, `#L10`, `:42`, `:10-20`) from a path. */
export function splitLineSpec(input: string): LineSpec {
	const hash = input.match(/^(.*?)#L(\d+)(?:-L?(\d+))?$/);
	if (hash?.[1] !== undefined && hash[2] !== undefined) {
		return { rest: hash[1], line: Number(hash[2]), endLine: hash[3] !== undefined ? Number(hash[3]) : undefined };
	}
	const colon = input.match(/^(.*?):(\d+)(?:-(\d+))?$/);
	if (colon?.[1] && colon[2] !== undefined) {
		return { rest: colon[1], line: Number(colon[2]), endLine: colon[3] !== undefined ? Number(colon[3]) : undefined };
	}
	return { rest: input };
}

// Marked URL-encodes local href/src attributes. Decode the path exactly once, after
// splitting link syntax: a literal %23L42 or %3A42 belongs to the filename.
function decodePath(path: string): string {
	if (!path.includes("%")) return path;
	return path.replace(/(?:%[\da-f]{2})+/gi, octets => {
		try { return decodeURIComponent(octets); }
		catch { return octets; } // A malformed escape must not break a click.
	});
}

function parseDiff(spec: string): LinkTarget | null {
	if (!spec) return null;
	// HEAD, a..b or a commit, optionally followed by :path.
	const colon = spec.indexOf(":");
	const rev = colon < 0 ? spec : spec.slice(0, colon);
	const path = colon < 0 ? "" : spec.slice(colon + 1);
	if (!rev) return null;
	return { kind: "diff", rev, ...(path ? { path: decodePath(path) } : {}) };
}

/**
 * Classifies an href found in rendered Markdown. `cwd` resolves relative paths
 * (the session cwd in chat; the Markdown file's directory in previews).
 * Returns null for links the app should ignore (in-page anchors, unknown schemes).
 */
export function parseLink(href: string, cwd: string, project = cwd): LinkTarget | null {
	if (!href) return null;
	if (/^https?:\/\//i.test(href)) return { kind: "external", href };
	if (/^(mailto|tel):/i.test(href)) return { kind: "external", href };
	if (href.startsWith("#")) return null;
	if (href.startsWith("diff:")) return parseDiff(href.slice(5));
	const local = href.replace(/^file:\/\/[^/]*/i, "");
	const spec = splitLineSpec(local);
	if (!spec.rest || /^[a-z][a-z0-9+.-]*:/i.test(spec.rest)) return null;
	const decoded = decodePath(spec.rest);
	if (decoded.includes("\0")) return null;
	const path = resolvePath(cwd, decoded);
	const target: LinkTarget = { kind: "file", path, ...lineProps(spec) };
	// Some replies include the project basename in a relative reference. Only offer
	// a second candidate inside this project, never retarget absolute or parent paths.
	const root = project.replace(/\/+$/, "");
	const prefix = root.slice(root.lastIndexOf("/") + 1) + "/";
	const relative = decoded.replace(/^(?:\.\/)+/, "");
	if (root && (cwd === root || cwd.startsWith(root + "/")) && relative.startsWith(prefix) && !relative.split("/").includes("..")) {
		const candidate = resolvePath(root, relative.slice(prefix.length).replace(/^\/+/, ""));
		if (candidate !== path) target.fallbackPath = candidate;
	}
	return target;
}

function lineProps(spec: LineSpec): { line?: number; endLine?: number } {
	const out: { line?: number; endLine?: number } = {};
	if (spec.line !== undefined) out.line = spec.line;
	if (spec.endLine !== undefined) out.endLine = spec.endLine;
	return out;
}

/**
 * Rewrites a Markdown image src to a fetchable URL: local absolute paths (and
 * cwd-relative ones) go through /api/fs/raw; http(s)/data stay untouched.
 */
export function imageSrc(src: string, cwd: string): string {
	if (/^(https?:|data:|blob:)/i.test(src)) return src;
	if (src.startsWith("/api/") || src.startsWith("/canvas/")) return src;
	const path = resolvePath(cwd, decodePath(src.replace(/^file:\/\/[^/]*/i, "")));
	return `/api/fs/raw?path=${encodeURIComponent(path)}${/\.svg$/i.test(path) ? "&render=1" : ""}`;
}
