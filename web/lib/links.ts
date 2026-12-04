// Pure link-target parser for rendered Markdown (chat + Markdown preview).
// Understands http(s), diff:…, file://…, absolute and cwd-relative paths with
// optional line specs (`:42`, `:10-20`, `#L10`, `#L10-L20`).

export type LinkTarget =
	| { kind: "external"; href: string }
	| { kind: "diff"; rev: string; path?: string }
	| { kind: "file"; path: string; line?: number; endLine?: number };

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

function parseDiff(spec: string): LinkTarget | null {
	if (!spec) return null;
	if (spec.startsWith("HEAD:")) {
		const path = spec.slice(5);
		return { kind: "diff", rev: "HEAD", ...(path ? { path } : {}) };
	}
	if (spec === "HEAD") return { kind: "diff", rev: "HEAD" };
	// `a..b[:path]` or `<sha>[:path]`
	const colon = spec.indexOf(":");
	const rev = colon < 0 ? spec : spec.slice(0, colon);
	const path = colon < 0 ? "" : spec.slice(colon + 1);
	if (!rev) return null;
	return { kind: "diff", rev, ...(path ? { path } : {}) };
}

/**
 * Classifies an href found in rendered Markdown. `cwd` resolves relative paths
 * (the session cwd in chat; the Markdown file's directory in previews).
 * Returns null for links the app should ignore (in-page anchors, unknown schemes).
 */
export function parseLink(href: string, cwd: string): LinkTarget | null {
	if (!href) return null;
	if (/^https?:\/\//i.test(href)) return { kind: "external", href };
	if (/^(mailto|tel):/i.test(href)) return { kind: "external", href };
	if (href.startsWith("#")) return null;
	if (href.startsWith("diff:")) return parseDiff(href.slice(5));
	if (/^file:\/\//i.test(href)) {
		let rest = href.replace(/^file:\/\/[^/]*/i, "");
		try {
			rest = decodeURI(rest);
		} catch {
			/* keep raw */
		}
		const spec = splitLineSpec(rest);
		if (!spec.rest.startsWith("/")) return null;
		return { kind: "file", path: spec.rest, ...lineProps(spec) };
	}
	const spec = splitLineSpec(href);
	if (/^[a-z][a-z0-9+.-]*:/i.test(spec.rest)) return null; // not a filename's trailing :line
	const path = spec.rest.startsWith("/") ? spec.rest : resolvePath(cwd, spec.rest);
	if (!spec.rest) return null;
	return { kind: "file", path, ...lineProps(spec) };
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
	let path = src;
	if (/^file:\/\//i.test(src)) path = src.replace(/^file:\/\/[^/]*/i, "");
	if (!path.startsWith("/")) path = resolvePath(cwd, path);
	return `/api/fs/raw?path=${encodeURIComponent(path)}${/\.svg$/i.test(path) ? "&render=1" : ""}`;
}
