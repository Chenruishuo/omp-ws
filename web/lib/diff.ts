// Unified-diff parser for the diff viewer.

export interface DiffLine {
	kind: "ctx" | "add" | "del" | "hunk";
	text: string;
	oldNo?: number;
	newNo?: number;
}

export interface DiffFile {
	/** Display path (new path, or old when deleted). */
	path: string;
	oldPath: string;
	newPath: string;
	adds: number;
	dels: number;
	binary: boolean;
	lines: DiffLine[];
}

function stripPrefix(path: string): string {
	return path.replace(/^[ab]\//, "");
}

export function parseUnifiedDiff(diff: string): DiffFile[] {
	const files: DiffFile[] = [];
	let file: DiffFile | null = null;
	let oldNo = 0;
	let newNo = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) {
			const m = line.match(/^diff --git (?:"?a\/([^"]+)"?|(\S+)) (?:"?b\/([^"]+)"?|(\S+))$/);
			const oldPath = stripPrefix(m?.[1] ?? m?.[2] ?? "");
			const newPath = stripPrefix(m?.[3] ?? m?.[4] ?? oldPath);
			file = {
				path: newPath === "/dev/null" ? oldPath : newPath,
				oldPath,
				newPath,
				adds: 0,
				dels: 0,
				binary: false,
				lines: [],
			};
			files.push(file);
			continue;
		}
		if (!file) {
			// Diff without a `diff --git` preamble (e.g. plain `git diff` on one file).
			if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("@@")) {
				file = { path: "", oldPath: "", newPath: "", adds: 0, dels: 0, binary: false, lines: [] };
				files.push(file);
			} else {
				continue;
			}
		}
		if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
			file.binary = true;
			continue;
		}
		if (!file.lines.length && line.startsWith("--- ")) {
			const p = stripPrefix(line.slice(4).trim());
			if (!file.oldPath) file.oldPath = p;
			if (!file.path && p !== "/dev/null") file.path = p;
			continue;
		}
		if (!file.lines.length && line.startsWith("+++ ")) {
			const p = stripPrefix(line.slice(4).trim());
			if (!file.newPath) file.newPath = p;
			if (p !== "/dev/null") file.path = p;
			continue;
		}
		const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
		if (hunk) {
			oldNo = Number(hunk[1]);
			newNo = Number(hunk[2]);
			file.lines.push({ kind: "hunk", text: line });
			continue;
		}
		if (file.lines.length === 0) continue; // index/mode/similarity headers
		if (line.startsWith("+")) {
			file.lines.push({ kind: "add", text: line.slice(1), newNo: newNo++ });
			file.adds++;
		} else if (line.startsWith("-")) {
			file.lines.push({ kind: "del", text: line.slice(1), oldNo: oldNo++ });
			file.dels++;
		} else if (line.startsWith(" ")) {
			file.lines.push({ kind: "ctx", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
		}
		// "\ No newline at end of file" and anything else: skip
	}
	return files; // pure renames, mode changes and empty-file additions have no hunks
}
