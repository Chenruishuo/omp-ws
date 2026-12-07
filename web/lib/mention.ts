// Pure helpers for `@` workspace file mentions and Files-pane reference insertion.

export interface AtMention {
	/** Index of the `@` character in `text`. */
	start: number;
	/** Cursor offset where the mention ends. */
	end: number;
	/** Text after `@` up to `cursor`. */
	query: string;
}

/**
 * Find an active `@path` mention immediately before `cursor`.
 * Requires `@` to be at start-of-input or preceded by whitespace / opening punctuation
 * so email addresses like `user@example.com` do not trigger file completion.
 */
export function findAtMention(text: string, cursor: number): AtMention | null {
	if (cursor < 1 || cursor > text.length) return null;
	let i = cursor - 1;
	while (i >= 0) {
		const ch = text[i]!;
		if (/\s/.test(ch)) return null;
		if (ch === "@") {
			if (i > 0 && !/[\s([{"'`]/.test(text[i - 1]!)) return null;
			return { start: i, end: cursor, query: text.slice(i + 1, cursor) };
		}
		i--;
	}
	return null;
}

/**
 * Replace an active `@mention` with the chosen path.
 * Directories keep the mention open (`@dir/`) so users can immediately narrow children;
 * files append a trailing space unless one already follows.
 */
export function applyAtMention(text: string, mention: AtMention, entryPath: string): { text: string; cursor: number } {
	const isDir = entryPath.endsWith("/");
	const after = text.slice(mention.end);
	const needsSpace = !isDir && (after.length === 0 || !/^\s/.test(after));
	const inserted = `@${entryPath}${needsSpace ? " " : ""}`;
	const next = `${text.slice(0, mention.start)}${inserted}${after}`;
	return { text: next, cursor: mention.start + inserted.length };
}

/** Format a workspace path relative to `cwd` when inside it, otherwise keep the absolute path. */
export function formatRelativeRef(fullPath: string, cwd: string, isDir: boolean): string {
	const cleanCwd = cwd.replace(/\/+$/, "");
	const cleanFull = fullPath.replace(/\/+$/, "");
	let ref = fullPath;
	if (cleanCwd && cleanFull.startsWith(`${cleanCwd}/`)) {
		ref = cleanFull.slice(cleanCwd.length + 1);
	} else if (cleanCwd && cleanFull === cleanCwd) {
		ref = ".";
	}
	if (isDir && !ref.endsWith("/")) ref += "/";
	return ref;
}
