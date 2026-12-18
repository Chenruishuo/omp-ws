import { expect, test } from "bun:test";
import { Window } from "happy-dom";

// The store reads browser preferences when its singleton is constructed.
async function withBrowser(run: (browser: Window, App: typeof import("../../web/lib/store.ts").App) => void) {
	const browser = new Window({ width: 1200 });
	const old = {
		window: Object.getOwnPropertyDescriptor(globalThis, "window"),
		localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
	};
	try {
		Object.defineProperties(globalThis, {
			window: { configurable: true, value: browser },
			localStorage: { configurable: true, value: browser.localStorage },
		});
		run(browser, (await import("../../web/lib/store.ts")).App);
	} finally {
		for (const key of ["window", "localStorage"] as const) {
			if (old[key]) Object.defineProperty(globalThis, key, old[key]);
			else Reflect.deleteProperty(globalThis, key);
		}
		await browser.happyDOM.close();
	}
}

test("a first Canvas update behind a collapsed board leaves the current preview selected and marks Canvas unread", () =>
	withBrowser((_, App) => {
		const app = new App();
		app.currentId = "one";
		const target = { type: "file" as const, path: "/report.pdf" };
		app.openViewer(target);
		app.setBoardCollapsed(true);
		app["handleFrame"]({ t: "event", sessionId: "one", event: { kind: "canvas", canvas: { version: 1, url: "/canvas/one", updatedAt: 1 } } });
		expect(app.boardCollapsed).toBe(true);
		app.setBoardCollapsed(false);
		expect(app.board("one")).toMatchObject({ tab: "viewer", viewer: target, canvasBadge: true });
		app.setBoardTab("canvas");
		expect(app.board("one").canvasBadge).toBe(false);
		app.setBoardCollapsed(true);
		app["handleFrame"]({ t: "event", sessionId: "one", event: { kind: "canvas", canvas: { version: 2, url: "/canvas/one", updatedAt: 2 } } });
		expect(app.board("one").canvasBadge).toBe(true);
	}));

test("the first file link after moving a session opens in the new directory even before Board mounts", () =>
	withBrowser((_, App) => {
		const app = new App();
		app.currentId = "moving";
		app.board("moving", "/old").filesPath = "/old/nested";
		app.setBoardCollapsed(true);
		app.sessions = [{ id: "moving", cwd: "/new", ompSessionId: "native", historyToken: "moved", title: "test", status: "idle", createdAt: 0, lastActivityAt: 0, pendingUi: 0, queued: 0 }];
		const target = { type: "file" as const, path: "/new/file.ts", line: 9 };
		app.openViewer(target);
		expect(app.board("moving", "/new")).toMatchObject({ tab: "viewer", viewer: target, filesPath: null });
	}));

test("directory results enter Files, and late results cannot replace another link, tab or session", () =>
	withBrowser((_, App) => {
		const app = new App();
		app.currentId = "one";
		const folder = { type: "file" as const, path: "/docs/docs/笔记", fallbackPath: "/docs/笔记" };
		app.openViewer(folder);
		app.currentId = "two";
		expect(app.resolveViewerPath(folder, true)).toBe(false);
		app.currentId = "one";
		app.setBoardTab("git");
		expect(app.resolveViewerPath(folder, true)).toBe(false);
		expect(app.board("one").tab).toBe("git");
		const again = { ...folder };
		app.openViewer(again);
		expect(app.resolveViewerPath(folder, false)).toBe(false);
		app.resolveViewerPath(again, true);
		expect(app.board("one")).toMatchObject({ tab: "files", filesPath: folder.path });
	}));

test("a missing project-prefixed path retries once without losing the line range", () =>
	withBrowser((_, App) => {
		const app = new App();
		app.currentId = "one";
		const target = { type: "file" as const, path: "/docs/docs/笔记.md", fallbackPath: "/docs/笔记.md", line: 4, endLine: 6 };
		app.openViewer(target);
		app.resolveViewerPath(target, false);
		const retry = app.board("one").viewer;
		expect(retry).toEqual({ type: "file", path: target.fallbackPath, line: 4, endLine: 6 });
		if (retry?.type !== "file") throw Error("missing retry");
		expect(app.resolveViewerPath(retry, false)).toBe(false);
	}));

test("phone links preserve the saved desktop collapse; desktop links reopen Viewer at the saved width", () =>
	withBrowser((browser, App) => {
		const original = new App();
		original.setSplit(410);
		original.setBoardCollapsed(true);
		const app = new App();
		app.currentId = "two";
		browser.happyDOM.setViewport({ width: 390, height: 840 });
		app.openViewer({ type: "file", path: "/note.md" });
		expect(app.mobilePane).toBe("board");
		expect(new App().boardCollapsed).toBe(true);
		browser.happyDOM.setViewport({ width: 800, height: 840 });
		const diff = { type: "diff" as const, rev: "HEAD" };
		app.openViewer(diff);
		expect(app.board("two")).toMatchObject({ tab: "viewer", viewer: diff });
		expect(new App()).toMatchObject({ boardCollapsed: false, splitPx: 410 });
	}));
