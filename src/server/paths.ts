import { access, constants, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { WorkspaceError } from "./hub-types.ts";

export function expandHome(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return homedir() + path.slice(1);
	return path;
}

/** Resolve and check the destination before stopping an idle child. */
export async function moveDestination(path: string, current: string): Promise<string> {
	const expanded = typeof path === "string" ? expandHome(path) : "";
	if (!expanded.startsWith("/")) throw new WorkspaceError("Choose an absolute directory or a path under ~/.", "bad_request");
	const target = await realpath(expanded).catch(() => null);
	if (!target || !(await stat(target)).isDirectory()) throw new WorkspaceError(`Not a directory: ${expanded}`, "bad_request");
	if (target === await realpath(current).catch(() => current)) throw new WorkspaceError("Already in this directory.", "bad_request");
	await access(target, constants.X_OK).catch(() => { throw new WorkspaceError(`Cannot enter ${target}`, "bad_request"); });
	return target;
}
