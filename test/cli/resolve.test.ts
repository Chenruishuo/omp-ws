import { describe, expect, test } from "bun:test";
import { resolveSession } from "../../src/cli/resolve.ts";
import { CtlError } from "../../src/cli/errors.ts";
import type { SessionSummary } from "../../src/shared/protocol.ts";

function summary(id: string, title: string, status: SessionSummary["status"] = "idle"): SessionSummary {
	return {
		id,
		ompSessionId: id,
		historyToken: "token",
		title,
		cwd: "/tmp",
		status,
		createdAt: 0,
		lastActivityAt: 0,
		pendingUi: 0,
		queued: 0,
	};
}

const SELF = "11111111-1111-4111-8111-111111111111";
const sessions = [
	summary(SELF, "Controller"),
	summary("22222222-2222-4222-8222-222222222222", "Loop 导读"),
	summary("33333333-3333-4333-8333-333333333333", "loop连接方式"),
	summary("44444444-4444-4444-8444-444444444444", "Dup Title"),
	summary("55555555-5555-4555-8555-555555555555", "Dup Title"),
];

describe("session resolution", () => {
	test("self, exact id, id prefix, exact title, title substring", () => {
		expect(resolveSession("self", sessions, SELF).id).toBe(SELF);
		expect(resolveSession("22222222-2222-4222-8222-222222222222", sessions, SELF).id).toBe(sessions[1]!.id);
		expect(resolveSession("2222", sessions, SELF).id).toBe(sessions[1]!.id);
		expect(resolveSession("Loop 导读", sessions, SELF).id).toBe(sessions[1]!.id);
		expect(resolveSession("LOOP 导读", sessions, SELF).id).toBe(sessions[1]!.id);
		// A duplicated exact title is ambiguous too, never a silent pick.
		expect(() => resolveSession("Dup Title", sessions, SELF)).toThrow(/matches 2 sessions/);
		// A unique substring is enough.
		expect(resolveSession("连接", sessions, SELF).id).toBe(sessions[2]!.id);
	});

	test("an ambiguous match exits 2 and lists the candidates", () => {
		const failure = (() => {
			try {
				resolveSession("Dup", sessions, SELF);
				return undefined;
			} catch (err) {
				return err;
			}
		})();
		expect(failure).toBeInstanceOf(CtlError);
		const err = failure as CtlError;
		expect(err.exit).toBe(2);
		expect(err.message).toContain("matches 2 sessions");
		expect(err.message).toContain("44444444");
		expect(err.message).toContain("55555555");
		// Prefix ambiguity lists candidates too.
		expect(() => resolveSession("4", sessions, SELF)).toThrow(/no session matches/);
		expect(() => resolveSession("44444444-4444", [...sessions, summary("44444444-4444-4444-8444-4444444444ff", "other")], SELF)).toThrow(/matches 2 sessions/);
	});

	test("unknown and self without an id are usage errors", () => {
		expect(() => resolveSession("nope", sessions, SELF)).toThrow(/no session matches/);
		expect(() => resolveSession("self", sessions, undefined)).toThrow(/OMP_WS_SESSION_ID/);
		expect(() => resolveSession("self", sessions, "99999999-9999-4999-8999-999999999999")).toThrow(/not registered/);
		expect(() => resolveSession("  ", sessions, SELF)).toThrow(/required/);
	});
});
