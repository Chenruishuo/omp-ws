import type { DisplayMessage, SessionSnapshot, SessionSummary } from "../../src/shared/protocol.ts";
import { isRecord } from "../../src/shared/messages.ts";
import type { App } from "./store.ts";

/** Names one view of a native conversation: rows (and their indexes) are comparable only within it. */
export function historyIdentity(summary: Pick<SessionSummary, "ompSessionId" | "historyToken">): string {
	return `${summary.ompSessionId}\0${summary.historyToken}`;
}

/** Where a transcript was left when not at its bottom: a row of `history`, and its top relative to the viewport top. */
export interface ScrollAnchor {
	history: string;
	key: string;
	offset: number;
}

/** Capture the owner of the rows when installed. Summary/state events can update the same snapshot object. */
export class DisplayedHistory {
	readonly workspaceId: string;
	readonly sessionId: string;
	readonly token: string;
	loadingOlder = false;

	constructor(readonly snapshot: SessionSnapshot) {
		const { id, ompSessionId, historyToken } = snapshot.summary;
		this.workspaceId = id;
		this.sessionId = ompSessionId;
		this.token = historyToken;
	}

	owns(snapshot: SessionSnapshot | null): boolean {
		return snapshot === this.snapshot && !!this.sessionId && !!this.token && !snapshot.summary.historyRecovery
			&& snapshot.summary.historySynced !== false
			&& snapshot.summary.ompSessionId === this.sessionId && snapshot.summary.historyToken === this.token
			&& (!snapshot.state?.sessionId || snapshot.state.sessionId === this.sessionId);
	}

	/** `limit`: rows to request (the server caps a page at 500). */
	async loadOlder(app: Pick<App, "cmd" | "historyOf" | "touch">, limit = 100): Promise<boolean> {
		const snap = this.snapshot;
		const first = snap.messages[0];
		if (!first || !snap.hasMore || this.loadingOlder || app.historyOf(snap) !== this) return false;
		this.loadingOlder = true;
		app.touch();
		try {
			const page = await app.cmd({ type: "older_messages", before: first.index, limit }, this.workspaceId);
			if (app.historyOf(snap) !== this || !isRecord(page) || !Array.isArray(page.messages)) return false;
			const older = page.messages.filter((m): m is DisplayMessage => isRecord(m) && typeof m.index === "number" && m.index < first.index);
			snap.messages = [...older, ...snap.messages]; // older_messages is ordered oldest first.
			snap.hasMore = page.hasMore === true;
			return true;
		} finally {
			this.loadingOlder = false;
			app.touch();
		}
	}
}
