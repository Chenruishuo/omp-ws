// Errors and secret redaction for omp-ws-ctl.
// Exit codes: 0 ok, 1 error, 2 usage or ambiguity, 3 timeout, 4 waiting for a dialog.

import { AsyncLocalStorage } from "node:async_hooks";

export class CtlError extends Error {
	constructor(
		message: string,
		readonly exit: number = 1,
	) {
		super(redact(message));
		this.name = "CtlError";
	}
}

export function usageError(message: string): CtlError {
	return new CtlError(message, 2);
}

export function timeoutError(message: string): CtlError {
	return new CtlError(message, 3);
}

/** The running server predates the snapshot route (it is not the code in this worktree). */
export class MissingSnapshotRoute extends CtlError {
	constructor() {
		super("server lacks /api/sessions/:id/snapshot — restart omp-ws");
		this.name = "MissingSnapshotRoute";
	}
}

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// An embedded main() may be called concurrently; never retain credentials beyond its invocation.
const invocation = new AsyncLocalStorage<Set<string>>();
export function withSecrets<T>(run: () => T): T { return invocation.run(new Set(), run); }

export function registerSecret(value: string | null | undefined): void {
	if (value) {
		invocation.getStore()?.add(value);
		invocation.getStore()?.add(JSON.stringify(value).slice(1, -1));
	}
}

export function redact(text: string): string {
	const secrets = invocation.getStore();
	if (!secrets?.size) return text;
	let out = text;
	for (const secret of secrets) {
		if (out.includes(secret)) out = out.split(secret).join("***".includes(secret) ? "[redacted]" : "***");
	}
	return out;
}
