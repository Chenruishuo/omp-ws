// Fixture-driven dev/visual-check server: serves dist/web plus a fake /ws that
// replays a scripted session (streaming text, tool calls, a pending form, a
// canvas) and fake /api/fs + /api/git. No omp, no network beyond localhost.
//   bun test/fixtures/web-mock.ts [port]
// OMP_WS_MOCK_EDIT=normal|empty|error|cancel|extension|hook|external-hook|committed|disconnect.
// OMP_WS_MOCK_EDIT_DELAY_MS delays replies for navigation/race tests. A fresh socket starts fresh.
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { messageText } from "../../src/shared/messages.ts";
import type {
	ClientFrame,
	CreateSessionRequest,
	DisplayMessage,
	ImageContent,
	ServerFrame,
	SessionSnapshot,
	SessionSummary,
	UiRequest,
} from "../../src/shared/protocol.ts";

const port = Number(process.argv[2] ?? 6010);
const distDir = join(import.meta.dir, "..", "..", "dist", "web");
const editCase = process.env.OMP_WS_MOCK_EDIT;
const editDelay = Number(process.env.OMP_WS_MOCK_EDIT_DELAY_MS ?? 0);
const sampleImage: ImageContent = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIB6OfkmgAAAABJRU5ErkJggg==" };

const now = Date.now();
const CWD = "/home/user/demo-project";

const FORM_HTML = `<form>
  <p><strong>Deploy checklist</strong> — confirm before I push to prod:</p>
  <label><input type="radio" name="env" value="staging" checked> Staging</label>
  <label><input type="radio" name="env" value="prod"> Production</label>
  <p>Steps to run:</p>
  <label><input type="checkbox" name="steps" value="migrate" checked> DB migration</label>
  <label><input type="checkbox" name="steps" value="assets"> Rebuild assets</label>
  <label><input type="checkbox" name="steps" value="cache"> Flush cache</label>
  <label>Release tag <input type="text" name="tag" required pattern="v\\d+\\.\\d+\\.\\d+" placeholder="v1.2.3"></label>
  <label>Canary % <input type="number" name="canary" min="0" max="100" value="10"></label>
</form>`;

const pendingForm: UiRequest = { id: "ui-form-1", method: "form", html: FORM_HTML };

const MD_REPLY = [
	"I profiled the hot path and fixed the quadratic join. Highlights:",
	"",
	"- Lookup is now $O(n \\log n)$ instead of $O(n^2)$; the constant factor drops too.",
	"- Memory stays flat: the cache costs $5 per month at current volume (about $3–$5/月 projected), not $49.99.",
	"- `$HOME/.cache/demo` holds the index; set `$DEMO_CACHE` to move it.",
	"",
	"The closed form of the estimator is",
	"",
	"$$\\hat\\theta = \\frac{1}{n}\\sum_{i=1}^{n} \\frac{x_i - \\mu}{\\sigma}$$",
	"",
	"```python",
	"def rank(scores: dict[str, float]) -> list[str]:",
	"    return sorted(scores, key=scores.get, reverse=True)",
	"```",
	"",
	"See [app.py:42](/home/user/demo-project/src/app.py:42), the full file [src/app.py](src/app.py), ",
	"the [pending changes](diff:HEAD:src/app.py) and [docs](README.md). External: [bun.sh](https://bun.sh).",
].join("\n");

const APP_PY = Array.from({ length: 80 }, (_, i) => {
	const n = i + 1;
	if (n === 1) return '"""Demo module for the omp-ws viewer."""';
	if (n === 40) return "def rank(scores: dict[str, float]) -> list[str]:";
	if (n === 41) return '    """Rank keys by score, best first."""';
	if (n === 42) return "    return sorted(scores, key=scores.get, reverse=True)  # hot path";
	if (n % 10 === 0) return `# section ${n / 10}`;
	return `value_${n} = ${n * 3}`;
}).join("\n");

const README_MD = `# demo-project\n\nA sample repo for the **omp-ws** viewer.\n\n- Math: $e^{i\\pi}+1=0$\n- Price: $5 flat.\n\n\`\`\`bash\nbun run dev\n\`\`\`\n\n[open app.py](src/app.py:42)\n`;

const DIFF = `diff --git a/src/app.py b/src/app.py
index 3f1a2b4..9c8d7e6 100644
--- a/src/app.py
+++ b/src/app.py
@@ -39,4 +39,5 @@
 def rank(scores: dict[str, float]) -> list[str]:
-    out = []
-    for k in scores:
-        out.append(k)
+    """Rank keys by score, best first."""
+    return sorted(scores, key=scores.get, reverse=True)  # hot path
diff --git a/README.md b/README.md
index 1111111..2222222 100644
--- a/README.md
+++ b/README.md
@@ -1,2 +1,3 @@
 # demo-project
+A sample repo for the omp-ws viewer.
`;

const CANVAS_HTML = `<!doctype html><meta charset="utf-8"><title>latency dashboard</title>
<body style="margin:0;font:14px system-ui;background:#101418;color:#dfe6ee;padding:24px">
<h2 style="margin:0 0 14px;color:#f0a84b">p99 latency — last 24h</h2>
<svg width="520" height="180" style="background:#161b22;border-radius:8px">
<polyline fill="none" stroke="#f0a84b" stroke-width="2.5"
 points="10,150 60,120 110,135 160,90 210,100 260,60 310,75 360,40 410,55 460,30 510,45"/>
</svg>
<p>Peak 412 ms · median 87 ms · <b style="color:#6fd18a">-38% vs yesterday</b></p></body>`;

function summary(status: SessionSummary["status"], pendingUi = 0): SessionSummary {
	return {
		id: "sess-demo",
		ompSessionId: "sess-demo",
		historyToken: "initial-history",
		title: "fix ranking hot path",
		cwd: CWD,
		status,
		model: { provider: "anthropic", id: "claude-sonnet-4-5" },
		thinkingLevel: "medium",
		createdAt: now - 3_600_000,
		lastActivityAt: now - 60_000,
		lastAssistantAt: now - 60_000,
		contextPercent: 37,
		pendingUi,
		queued: 0,
	};
}

const OTHER_SESSIONS: SessionSummary[] = [
	summary("running"),
	{
		...summary("idle"),
		id: "sess-2",
		ompSessionId: "sess-2",
		title: "write release notes",
		cwd: "/home/user/blog",
		lastActivityAt: now - 7_200_000,
		lastAssistantAt: now - 7_200_000,
		pendingUi: 0,
	},
	{
		...summary("error"),
		id: "sess-3",
		ompSessionId: "sess-3",
		title: "broken spawn demo",
		cwd: "/tmp",
		error: "omp exited during startup",
		lastActivityAt: now - 86_400_000,
		pendingUi: 0,
	},
];

const HISTORY: DisplayMessage[] = [
	{ index: 4, message: { role: "user", content: "Why is ranking slow on big score maps?", timestamp: now - 3_000_000 } },
	{
		index: 5,
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "The user reports slowness. Likely the O(n^2) loop in rank(). I should read the file and measure before concluding." },
				{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "src/app.py" } },
			],
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
		},
	},
	{
		index: 6,
		message: { role: "toolResult", toolCallId: "tc-1", toolName: "read", content: [{ type: "text", text: APP_PY.slice(0, 400) }] },
	},
	{
		index: 7,
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc-2", name: "bash", arguments: { command: "python -m timeit -s 'from src.app import rank' ..." } }],
			stopReason: "toolUse",
		},
	},
	{
		index: 8,
		message: {
			role: "toolResult",
			toolCallId: "tc-2",
			toolName: "bash",
			content: [{ type: "text", text: "1000 loops, best of 5: 412 usec per loop\n" }],
		},
	},
	{ index: 9, message: { role: "compactionSummary", content: [{ type: "text", text: "Earlier exploration of the scoring module was compacted (12 messages)." }] } },
	{ index: 10, message: { role: "assistant", content: [{ type: "text", text: MD_REPLY }], model: "claude-sonnet-4-5", usage: { input: 9000, output: 420, cacheRead: 0, cacheWrite: 0, totalTokens: 9420 } } },
	{ index: 11, message: { role: "user", content: "Nice. Now draw me a latency dashboard and prep the deploy.", timestamp: now - 600_000 } },
];

const BTW: NonNullable<SessionSnapshot["btw"]> = [
	{ id: "btw-lock", leafId: null, question: "What does the ranking lock protect?", answer: "It serializes writes to the **rank cache**.", status: "complete", createdAt: now - 300_000, updatedAt: now - 290_000 },
	{ id: "btw-old", leafId: null, question: "Old scratch question", answer: "An old answer.", status: "complete", createdAt: now - 900_000, updatedAt: now - 890_000 },
];
const btwHidden = new Set<string>();

function snapshot(): SessionSnapshot {
	return {
		summary: summary("running", 1),
		messages: HISTORY,
		hasMore: true,
		streaming: null,
		runningTools: [],
		pendingUi: [pendingForm],
		state: {
			model: { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", contextWindow: 200000 },
			thinkingLevel: "medium",
			thinkingLevels: ["off", "low", "medium", "high"],
			isStreaming: true,
			isCompacting: false,
			sessionId: "sess-demo",
			queuedMessages: { steering: [], followUp: ["also update the CHANGELOG"] },
			contextUsage: { tokens: 74000, contextWindow: 200000, percent: 37 },
			goal: "Ship the ranking fix",
			todoPhases: [
				{
					name: "deploy",
					tasks: [
						{ content: "profile rank()", status: "completed" },
						{ content: "fix quadratic join", status: "completed" },
						{ content: "draw latency dashboard", status: "in_progress" },
						{ content: "deploy to staging", status: "pending" },
					],
				},
			],
		},
		subagents: [
			{ id: "sub-1", status: "running", task: "update CHANGELOG with release notes" },
			{ id: "sub-2", status: "completed", task: "audit callers of rank()" },
		],
		canvas: { version: 3, title: "latency dashboard", url: "/canvas/tok-demo/", updatedAt: now - 120_000 },
		commands: [
			{ name: "compact", description: "Summarize and shrink the conversation" },
			{ name: "link", description: "Link this session to a Feishu chat" },
			{ name: "model", description: "Switch model", input: { hint: "<provider/model>" } },
			{ name: "security", description: "Run a security scan", input: { hint: "<plan|scan|status>" } },
		],
		btw: BTW,
		btwHidden: [...btwHidden],
	};
}

const fixtureSessions: SessionSummary[] = editCase ? OTHER_SESSIONS.map(s => ({ ...s, status: "idle", error: undefined })) : [...OTHER_SESSIONS];
const pastConversation = { id: "11111111-1111-4111-8111-111111111111", title: "Previous chart conversation", cwd: CWD, mtimeMs: now - 60_000 };
const createdSessions = new Set<string>();

function editSnapshot(session: SessionSummary): SessionSnapshot {
	return {
		summary: { ...session }, state: { sessionId: session.ompSessionId, isStreaming: false, isCompacting: false },
		messages: editCase === "empty" || (createdSessions.has(session.id) && session.id !== pastConversation.id) ? [] : [
			{ index: 0, editKey: "chart-request", message: { role: "user", content: [{ type: "text", text: "Inspect the attached chart" }, sampleImage] } },
			{ index: 1, message: { role: "assistant", content: [{ type: "text", text: "The chart shows a peak." }] } },
		],
		hasMore: false, streaming: null, runningTools: [], pendingUi: [], subagents: [], canvas: null,
		commands: editCase === "extension" ? [{ name: "rewind", source: "extension" }, { name: "branch", source: "extension" }] : [],
	};
}

const PICKER_ROWS = [
	{ provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", roles: [{ role: "default", label: "default" }], thinkingLevel: "medium", current: true },
	{ provider: "anthropic", id: "claude-opus-4-5", name: "Claude Opus 4.5", roles: [{ role: "smart", label: "smart" }], thinkingLevel: "high" },
	{ provider: "openai", id: "gpt-5.2", name: "GPT-5.2", thinkingLevel: "medium" },
	{ provider: "deepseek", id: "deepseek-v4", name: "DeepSeek V4", overContext: true },
	{ provider: "step", id: "step-5", name: "Step 5", roles: [{ role: "fast", label: "fast" }] },
];

type SocketData = {
	scripted?: boolean;
	sessions?: Map<string, SessionSnapshot>;
	hook?: { id: string; sessionId: string; resolve: (ok: boolean) => void };
	reload?: Map<string, DisplayMessage[]>;
};
type WS = ServerWebSocket<SocketData>;

function sendFrame(ws: WS, frame: ServerFrame): void {
	ws.send(JSON.stringify(frame));
}
function sendEvent(ws: WS, event: unknown): void {
	sendFrame(ws, { t: "event", sessionId: "sess-demo", event } as ServerFrame);
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Streams a short assistant turn: tool call → tool result → markdown text. */
async function streamTurn(ws: WS, finalText: string): Promise<void> {
	const mid = `msg-live-${Date.now()}`;
	sendEvent(ws, { kind: "omp", frame: { type: "agent_start" } });
	sendEvent(ws, {
		kind: "omp",
		frame: {
			type: "message_update",
			messageId: mid,
			assistantMessageEvent: { type: "start", message: { role: "assistant", content: [] } },
		},
	});
	// a tool call streams in
	sendEvent(ws, {
		kind: "omp",
		frame: {
			type: "message_update",
			messageId: mid,
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, block: { type: "toolCall", id: "tc-live", name: "bash", arguments: {} } },
		},
	});
	await sleep(300);
	for (const chunk of ['{"command"', ': "bun test', ' --filter ranking"}']) {
		sendEvent(ws, { kind: "omp", frame: { type: "message_update", messageId: mid, assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: chunk } } });
		await sleep(120);
	}
	sendEvent(ws, {
		kind: "omp",
		frame: {
			type: "message_update",
			messageId: mid,
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { type: "toolCall", id: "tc-live", name: "bash", arguments: { command: "bun test --filter ranking" } },
			},
		},
	});
	sendEvent(ws, { kind: "omp", frame: { type: "tool_execution_start", toolCallId: "tc-live", toolName: "bash", args: { command: "bun test --filter ranking" } } });
	await sleep(900);
	sendEvent(ws, { kind: "omp", frame: { type: "tool_execution_end", toolCallId: "tc-live", toolName: "bash", result: { content: [{ type: "text", text: "12 pass, 0 fail\n" }] } } });
	const toolMsgIndex = nextIndex++;
	sendEvent(ws, { kind: "message", message: { index: toolMsgIndex - 1, messageId: mid, message: { role: "assistant", content: [{ type: "toolCall", id: "tc-live", name: "bash", arguments: { command: "bun test --filter ranking" } }], stopReason: "toolUse" } } });
	sendEvent(ws, { kind: "message", message: { index: toolMsgIndex, message: { role: "toolResult", toolCallId: "tc-live", toolName: "bash", content: [{ type: "text", text: "12 pass, 0 fail\n" }] } } });

	// then text streams
	const mid2 = `${mid}-b`;
	sendEvent(ws, { kind: "omp", frame: { type: "message_update", messageId: mid2, assistantMessageEvent: { type: "start", message: { role: "assistant", content: [] } } } });
	sendEvent(ws, { kind: "omp", frame: { type: "message_update", messageId: mid2, assistantMessageEvent: { type: "text_start", contentIndex: 0, block: { type: "text", text: "" } } } });
	const words = finalText.split(/(?<=\s)/);
	for (let i = 0; i < words.length; i += 3) {
		sendEvent(ws, { kind: "omp", frame: { type: "message_update", messageId: mid2, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: words.slice(i, i + 3).join("") } } });
		await sleep(90);
	}
	sendEvent(ws, { kind: "omp", frame: { type: "message_update", messageId: mid2, assistantMessageEvent: { type: "text_end", contentIndex: 0, content: finalText, block: { type: "text", text: finalText } } } });
	const idx = nextIndex++;
	sendEvent(ws, { kind: "message", message: { index: idx, messageId: mid2, message: { role: "assistant", content: [{ type: "text", text: finalText }], model: "claude-sonnet-4-5" } } });
	sendEvent(ws, { kind: "omp", frame: { type: "agent_end" } });
	sendEvent(ws, { kind: "summary", summary: { ...summary("waiting", 1), lastAssistantAt: Date.now() } });
}

let nextIndex = 12;
let formPending = true;

async function runScript(ws: WS): Promise<void> {
	await sleep(1200);
	sendEvent(ws, { kind: "canvas", canvas: { version: 4, title: "latency dashboard", url: "/canvas/tok-demo/", updatedAt: Date.now() } });
	await streamTurn(
		ws,
		"Tests pass. The dashboard is on the **canvas** and the deploy checklist above needs your answer — see $p99$ drop in [the diff](diff:HEAD:src/app.py).",
	);
}

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

const server = Bun.serve<SocketData, never>({
	hostname: "127.0.0.1",
	port,
	async fetch(req, srv) {
		const url = new URL(req.url);
		const p = url.pathname;
		if (p === "/ws") {
			const data: SocketData = editCase ? { sessions: new Map(fixtureSessions.map(s => [s.id, editSnapshot(s)])) } : {};
			return srv.upgrade(req, { data }) ? undefined : new Response("upgrade failed", { status: 400 });
		}
		if (p === "/api/me") return json({ authenticated: true, passwordRequired: false });
		if (p === "/api/health") return json({ ok: true, version: "mock" });
		if (p === "/api/sessions") {
			if (req.method !== "POST") return json(fixtureSessions);
			const input = await req.json() as CreateSessionRequest;
			const id = input.resumeSessionId ?? crypto.randomUUID();
			if (input.resumeSessionId && id !== pastConversation.id) return json({ error: "No such fixture conversation" }, 404);
			if (createdSessions.has(id)) return json({ error: "Session is already open" }, 409);
			const session = { ...summary("idle"), id, ompSessionId: id, title: input.name || (input.ephemeral ? "Temp chat" : input.resumeSessionId ? pastConversation.title : "New fixture session"), cwd: input.cwd ?? `/tmp/scratch/${id}`, ...(input.ephemeral ? { ephemeral: true } : {}) };
			fixtureSessions.push(session);
			createdSessions.add(id);
			return json(session, 201);
		}
		if (p === "/api/omp-sessions") return json([{ ...pastConversation, held: createdSessions.has(pastConversation.id) }]);
		if (p === "/api/presets") {
			return json({
				presets: [
					{ name: "default", defaultModel: "anthropic/claude-sonnet-4-5" },
					{ name: "cheap", defaultModel: "deepseek/deepseek-v4", thinkingLevel: "low" },
				],
				defaultModel: "anthropic/claude-sonnet-4-5",
				recentCwds: [CWD, "/home/user/blog"],
				home: "/home/user",
			});
		}
		if (p === "/api/fs/list") {
			const path = url.searchParams.get("path") ?? CWD;
			if (path.endsWith("/src")) {
				return json({
					path,
					entries: [
						{ name: "app.py", kind: "file", size: APP_PY.length, mtimeMs: now - 500_000 },
						{ name: "util.py", kind: "file", size: 2048, mtimeMs: now - 86_400_000 },
					],
				});
			}
			return json({
				path,
				entries: [
					{ name: ".git", kind: "dir", size: 0, mtimeMs: now - 500_000 },
					{ name: "src", kind: "dir", size: 0, mtimeMs: now - 500_000 },
					{ name: "README.md", kind: "file", size: README_MD.length, mtimeMs: now - 1_000_000 },
					{ name: "chart.html", kind: "file", size: CANVAS_HTML.length, mtimeMs: now - 2_000_000 },
					{ name: "logo.png", kind: "file", size: 4096, mtimeMs: now - 3_000_000 },
				],
			});
		}
		if (p === "/api/fs/read") {
			const path = url.searchParams.get("path") ?? "";
			if (path.endsWith("app.py")) return json({ path, size: APP_PY.length, mtimeMs: now, kind: "text", text: APP_PY, language: "python" });
			if (path.endsWith("README.md")) return json({ path, size: README_MD.length, mtimeMs: now, kind: "text", text: README_MD, language: "markdown" });
			if (path.endsWith("chart.html")) return json({ path, size: CANVAS_HTML.length, mtimeMs: now, kind: "text", text: CANVAS_HTML, language: "xml" });
			if (path.endsWith(".png")) return json({ path, size: 4096, mtimeMs: now, kind: "image" });
			return json({ path, size: 64, mtimeMs: now, kind: "text", text: `mock content of ${path}\n` });
		}
		if (p === "/api/fs/raw") {
			const path = url.searchParams.get("path") ?? "";
			if (path.endsWith(".png")) {
				return new Response(Buffer.from(sampleImage.data, "base64"), { headers: { "Content-Type": "image/png" } });
			}
			if (path.endsWith("chart.html") && url.searchParams.get("render") === "1") {
				return new Response(CANVAS_HTML, { headers: { "Content-Type": "text/html", "Content-Security-Policy": "sandbox allow-scripts" } });
			}
			return new Response(path.endsWith("README.md") ? README_MD : APP_PY, { headers: { "Content-Type": "text/plain" } });
		}
		if (p === "/api/git/status") {
			return json({
				root: CWD,
				branch: "main",
				head: "9c8d7e6",
				files: [
					{ path: "src/app.py", index: "M", worktree: " " },
					{ path: "README.md", index: " ", worktree: "M" },
					{ path: "web/new-file.ts", index: "?", worktree: "?" },
				],
			});
		}
		if (p === "/api/git/diff") {
			return json({ root: CWD, diff: DIFF, label: `HEAD..worktree${url.searchParams.get("path") ? ` (${url.searchParams.get("path")})` : ""}` });
		}
		if (p.startsWith("/canvas/tok-demo/")) {
			return new Response(CANVAS_HTML, { headers: { "Content-Type": "text/html", "Content-Security-Policy": "sandbox allow-scripts" } });
		}
		// static SPA
		const file = Bun.file(join(distDir, p === "/" ? "index.html" : p.slice(1)));
		if (await file.exists()) return new Response(file);
		return new Response(Bun.file(join(distDir, "index.html")));
	},
	websocket: {
		open(ws: WS) {
			sendFrame(ws, { t: "hello", version: "mock-0.1", user: { authenticated: true, passwordRequired: false } });
			sendFrame(ws, { t: "sessions", sessions: fixtureSessions });
		},
		async message(ws: WS, raw) {
			let frame: ClientFrame;
			try {
				frame = JSON.parse(String(raw)) as ClientFrame;
			} catch {
				return;
			}
			if (frame.t === "ping") {
				sendFrame(ws, { t: "pong" });
				return;
			}
			if (frame.t === "subscribe") {
				let fixture = ws.data.sessions?.get(frame.sessionId);
				if (!fixture && createdSessions.has(frame.sessionId)) {
					fixture = editSnapshot(fixtureSessions.find(s => s.id === frame.sessionId)!);
					(ws.data.sessions ??= new Map()).set(frame.sessionId, fixture);
				}
				if (fixture) {
					sendFrame(ws, { t: "snapshot", sessionId: frame.sessionId, snapshot: fixture });
					return;
				}
				if (frame.sessionId === "sess-demo") {
					const snap = snapshot();
					if (!formPending) {
						snap.pendingUi = [];
						snap.summary.pendingUi = 0;
					}
					sendFrame(ws, { t: "snapshot", sessionId: "sess-demo", snapshot: snap });
					if (!ws.data.scripted) {
						ws.data.scripted = true;
						void runScript(ws);
					}
				} else {
					const other = OTHER_SESSIONS.find(s => s.id === frame.sessionId) ?? OTHER_SESSIONS[1]!;
					sendFrame(ws, {
						t: "snapshot",
						sessionId: frame.sessionId,
						snapshot: {
							summary: other,
							messages: [
								{ index: 0, message: { role: "user", content: "hello there" } },
								{ index: 1, message: { role: "assistant", content: [{ type: "text", text: "Hi! This is the *idle* demo session." }] } },
							],
							hasMore: false,
							streaming: null,
							runningTools: [],
							pendingUi: [],
							state: { isStreaming: false, isCompacting: false },
							subagents: [],
							canvas: null,
							commands: [],
						},
					});
				}
				return;
			}
			if (frame.t === "cmd") {
				const { cmd, reqId } = frame;
				const ok = (data?: unknown) => sendFrame(ws, { t: "cmd_result", reqId, ok: true, ...(data !== undefined ? { data } : {}) });
				const fail = (error: string) => sendFrame(ws, { t: "cmd_result", reqId, ok: false, error });
				const fixture = ws.data.sessions?.get(frame.sessionId);
				switch (cmd.type) {
					case "edit_message": {
						const source = fixture?.messages.find(m => m.index === cmd.index && m.editKey === cmd.editKey);
						if (!fixture || fixture.summary.ompSessionId !== cmd.sourceSessionId || fixture.summary.historyToken !== cmd.sourceHistoryToken || source?.message.role !== "user") return fail("This message is no longer available.");
						const content = source.message.content;
						return ok({ entryId: `entry-${source.index}`, text: messageText(source.message), images: Array.isArray(content) ? content.filter(b => b.type === "image") : [] });
					}
					case "resend_message": {
						if (editDelay) await sleep(editDelay);
						if (!fixture || editCase === "error" || fixture.summary.ompSessionId !== cmd.sourceSessionId || fixture.summary.historyToken !== cmd.sourceHistoryToken) return fail("Edit refused: stale conversation or path.");
						if (editCase === "cancel") return ok({ status: "cancelled" });
						const index = fixture.messages.findIndex(m => `entry-${m.index}` === cmd.entryId);
						const target = fixture.messages[index]?.message;
						if (!target) return fail("Target is no longer in the active transcript.");
						if (target.role !== "user" || !fixture.messages[index]?.editKey) return fail("Not an editable user message.");
						if (editCase === "hook" || editCase === "external-hook") {
							if (ws.data.hook) return fail("A tree hook is already waiting.");
							const { promise, resolve } = Promise.withResolvers<boolean>();
							const id = crypto.randomUUID();
							ws.data.hook = { id, sessionId: frame.sessionId, resolve };
							fixture.pendingUi = [{ id, method: "confirm", title: "Allow this edited send?" }];
							sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "ui_pending", pendingUi: fixture.pendingUi } });
							// Another client can answer the hook while this phone is displaying Board.
							const timer = editCase === "external-hook" ? setTimeout(() => {
								if (ws.data.hook?.id !== id) return;
								delete ws.data.hook;
								fixture.pendingUi = [];
								sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "ui_pending", pendingUi: [] } });
								resolve(true);
							}, editDelay || 1500) : undefined;
							const accepted = await promise;
							clearTimeout(timer);
							if (!accepted) return ok({ status: "cancelled" });
						}
						const messages = fixture.messages.slice(0, index);
						const images = Array.isArray(target.content) ? target.content.filter((b): b is ImageContent => b.type === "image") : [];
						const historyError = editCase === "committed" ? "Fixture history read interrupted" : undefined;
						if (historyError) (ws.data.reload ??= new Map()).set(frame.sessionId, messages);
						if (!historyError) {
							messages.push({ index, editKey: crypto.randomUUID(), message: { role: "user", content: [{ type: "text", text: cmd.text }, ...images] } });
							messages.push({ index: index + 1, message: { role: "assistant", content: [{ type: "text", text: `Reply to: ${cmd.text}` }] } });
						}
						fixture.messages = historyError ? [] : messages;
						if (historyError) fixture.summary.historyRecovery = "reload";
						fixture.summary.historyToken = crypto.randomUUID();
						sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "summary", summary: fixture.summary } });
						sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "reset" } });
						if (editCase === "disconnect") { ws.close(1011, "fixture lost edit reply"); return; }
						return ok(historyError ? { status: "not_sent", reason: historyError } : { status: "sent" });
					}
					case "reload_history": {
						const reload = ws.data.reload?.get(frame.sessionId);
						if (!fixture || !reload) return fail("No pending fixture history reload.");
						ws.data.reload?.delete(frame.sessionId);
						fixture.messages = reload;
						delete fixture.summary.historyRecovery;
						fixture.summary.historyToken = crypto.randomUUID();
						sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "summary", summary: fixture.summary } });
						sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "history" } });
						return ok({ sessionId: fixture.summary.ompSessionId, historyToken: fixture.summary.historyToken });
					}
					case "restart": {
						if (fixture) {
							if (fixture.pendingUi.length > 0 || fixture.summary.status === "running" || fixture.summary.status === "waiting") {
								return fail("Wait for the session to finish or stop it before restarting.");
							}
							const reload = ws.data.reload?.get(frame.sessionId);
							if (reload) {
								ws.data.reload?.delete(frame.sessionId);
								fixture.messages = reload;
							}
							delete fixture.summary.historyRecovery;
							fixture.summary.status = "idle";
							fixture.summary.historyToken = crypto.randomUUID();
							sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "summary", summary: fixture.summary } });
							sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "reset" } });
							sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "notice", level: "info", message: "Session restarted." } });
							return ok({ sessionId: fixture.summary.ompSessionId });
						}
						if (frame.sessionId === "sess-demo") {
							return fail("Wait for the session to finish or stop it before restarting.");
						}
						const other = OTHER_SESSIONS.find(s => s.id === frame.sessionId);
						if (other) {
							other.status = "idle";
							delete other.error;
							other.historyToken = crypto.randomUUID();
							sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "summary", summary: other } });
						}
						sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "reset" } });
						sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "notice", level: "info", message: "Session restarted." } });
						return ok({ sessionId: frame.sessionId });
					}
					case "model_picker":
						ok({ rows: PICKER_ROWS.filter(r => !cmd.query || `${r.provider}/${r.id} ${r.name}`.includes(cmd.query)), recent: 2, total: PICKER_ROWS.length });
						return;
					case "older_messages": {
						const older: DisplayMessage[] = Array.from({ length: 4 }, (_, i) => ({
							index: cmd.before - 4 + i,
							message: { role: i % 2 ? "assistant" : "user", content: i % 2 ? [{ type: "text", text: `older assistant message #${cmd.before - 4 + i}` }] : `older user message #${cmd.before - 4 + i}` },
						}));
						ok({ messages: older, hasMore: cmd.before - 4 > 0 });
						return;
					}
					case "ui_response":
						if (fixture) {
							const hook = ws.data.hook;
							if (!hook || hook.sessionId !== frame.sessionId || cmd.response.id !== hook.id) return fail("No such pending tree hook.");
							delete ws.data.hook;
							fixture.pendingUi = [];
							sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "ui_pending", pendingUi: [] } });
							ok();
							hook.resolve("confirmed" in cmd.response && cmd.response.confirmed);
							return;
						}
						formPending = false;
						ok();
						sendEvent(ws, { kind: "ui_pending", pendingUi: [] });
						sendEvent(ws, { kind: "summary", summary: summary("running", 0) });
						sendEvent(ws, { kind: "notice", level: "info", message: "Form answered — deploy continues." });
						return;
					case "prompt": {
						const other = OTHER_SESSIONS.find(s => s.id === frame.sessionId);
						const expectedToken = fixture?.summary.historyToken ?? other?.historyToken ?? "initial-history";
						const expectedNative = fixture?.summary.ompSessionId ?? other?.ompSessionId ?? frame.sessionId;
						if (cmd.expectedSessionId !== expectedNative || cmd.expectedHistoryToken !== expectedToken) return fail("Expected the displayed native session and history path; nothing was sent.");
						ok();
						if (fixture) {
							const message: DisplayMessage = { index: fixture.messages.length, editKey: crypto.randomUUID(), message: { role: "user", content: cmd.images?.length ? [{ type: "text", text: cmd.text }, ...cmd.images] : cmd.text } };
							fixture.messages.push(message);
							sendFrame(ws, { t: "event", sessionId: frame.sessionId, event: { kind: "message", message } });
							return;
						}
						const idx = nextIndex++;
						sendEvent(ws, { kind: "message", message: { index: idx, message: { role: "user", content: cmd.text, timestamp: Date.now() } } });
						void streamTurn(ws, `Echo from the mock: **${cmd.text.slice(0, 80)}** — noted. Inline math check: $x^2 + y^2 = r^2$ and a price $12 stays text.`);
						return;
					}
					case "abort_and_restore_queue":
						ok({ steering: [], followUp: [{ text: "also update the CHANGELOG" }] });
						sendEvent(ws, { kind: "summary", summary: summary("idle", 0) });
						return;
					case "subagent_messages":
						ok({
							messages: [
								{ role: "user", content: "Update the CHANGELOG for v0.4" },
								{ role: "assistant", content: [{ type: "toolCall", id: "sa-1", name: "read", arguments: { path: "CHANGELOG.md" } }] },
								{ role: "toolResult", toolCallId: "sa-1", toolName: "read", content: [{ type: "text", text: "# Changelog\n..." }] },
								{ role: "assistant", content: [{ type: "text", text: "Drafted the v0.4 section with the ranking fix." }] },
							],
						});
						return;
					case "btw_hide":
						if (cmd.hidden) btwHidden.add(cmd.recordId);
						else btwHidden.delete(cmd.recordId);
						ok({ hidden: [...btwHidden] });
						sendEvent(ws, { kind: "btw_hidden", ids: [...btwHidden] });
						return;
					default:
						ok();
				}
			}
		},
		close(ws: WS) { ws.data.hook?.resolve(false); },
	},
});

console.log(`web-mock listening on http://localhost:${server.port}`);
