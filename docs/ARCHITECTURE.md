# omp-ws architecture

omp-ws is a browser workspace (plus a Feishu bridge) on top of **omp**. It never
reimplements the agent: every session is one `omp --mode rpc-ui` child process, so
everything in `~/.omp/agent/` (models.yml, modelRoles/modelPresets, skills,
AGENTS.md/RULES.md, custom agents such as `critic`, MCP, hooks, bash guards,
commands) applies unchanged.

```
Browser ──WS /ws + REST──▶ omp-ws server (Bun) ──stdio JSONL──▶ omp --mode rpc-ui   (one per session)
Feishu  ──long connection─▶ feishu bridge ─┘        │
                                                    ├ host tool canvas_show  → /canvas/<token>/
                                                    └ file / git viewers      → /api/fs/*, /api/git/*
```

The wire contract is code: `src/shared/protocol.ts` (browser/server/Feishu types),
`src/shared/messages.ts` (delta rebuild + slimming helpers) and
`src/server/hub-types.ts` (in-process hub API). The omp RPC protocol reference is
`omp://rpc.md` (readable with omp's `read` tool / `cat omp://rpc.md`).

## Layout

| Path | Owner | Content |
| --- | --- | --- |
| `src/shared/` | contract | protocol types and pure helpers (no Node/DOM APIs) |
| `src/server/rpc-client.ts` | server | `OmpRpcClient`: spawn, v2 negotiation, `rpc_chunk` reassembly, `id` correlation, frame events, host tools |
| `src/server/session.ts` | server | `WorkspaceSession implements SessionHandle` |
| `src/server/hub.ts` | server | `Hub implements SessionHub`: registry, persistence, workspace commands |
| `src/server/canvas.ts` | server | `canvas_show` host tool, canvas store, file watching |
| `src/server/fs-api.ts` | server | `/api/fs/*`, `/api/git/*` |
| `src/server/auth.ts` | server | password login, cookies, Host/Origin checks |
| `src/server/http.ts` | server | `Bun.serve` routes + WebSocket hub |
| `src/server/main.ts` | server | CLI entry (`omp-ws`) |
| `src/feishu/` | feishu | Feishu bridge (consumes `SessionHub` only) |
| `web/` | web | Preact SPA, built by `scripts/build-web.ts` into `dist/web/` |
| `test/` | all | `bun test` suites (`test/server/*`, `test/feishu/*`, `test/shared/*`) |

## Process model

- A session is created with a fresh lowercase UUID `id`; omp is spawned as
  `omp --mode rpc-ui --session-id <id> --cwd <cwd> [--preset P] [--model M] [--thinking L] --append-system-prompt <workspace prompt>`.
  Resuming an existing omp session passes `--session-id <resumeSessionId>` (open-or-create). The workspace `id` is a stable URL and need not equal the native session ID. Launch overrides apply on first start, not on subsequent respawns.
  If an explicitly resumed conversation still has an accessible recorded directory, that is the workspace cwd; otherwise the launch cwd is used.
- `move` checks the current native ID, history token and original directory. A saved conversation moves using `omp session pack` and `omp session unpack --cwd` because the recorded cwd takes precedence over the launch directory. The workspace ID, native ID and Feishu link stay the same. A failed unpack reports the location of the recovery archive.
- Startup sequence after `ready`: `negotiate_protocol {2}` →
  `set_event_filter {events:null, messageUpdates:"delta"}` → `set_ask_dialog {enabled:true}` →
  `set_subagent_subscription {level:"progress"}` → `set_host_tools [canvas_show]` →
  `get_state` → `get_available_commands` → `get_subagents` → load history with
  `get_messages_page` (cursor loop; on `session_busy` or `stale_cursor` fall back to `get_messages`).
- A bare `/clear` uses RPC `clear_context`, not an agent prompt. `/restart` (or `{type:"restart"}`) gracefully stops the session's `omp` child over stdin EOF (when settled and idle) and respawns it in place with `--session-id <ompSessionId>`, preserving the workspace session, Feishu link, and canvas. `/sleep` (or `{type:"suspend"}`) stops the `omp` child while keeping the session parked in the sidebar (`status: "suspended"`, persisted in `state.json`); subscribing to a suspended session returns a snapshot without spawning `omp` until `{type:"wake"}` (or a prompt/restart) starts it again. Same-session history refreshes notify the browser without ending an unrelated Feishu turn.
- **Edit → Send** uses `navigate_tree` at the selected user entry without requesting a summary, then sends the edited text and original attachments in that same session. Opening the editor is read-only. The old continuation remains in the native tree but is not input to the new turn. Browser and Feishu prompts bind to the native session ID **and** an opaque history token so an input prepared before a workspace edit cannot slip onto its new path.
- A rebuilt branch can omit aborted work and replay Shake journal edits. When a prefix comparison fails, verify the retained native path, including its projected content, before sending. `reload_history` acknowledges the installed native ID and history token; moving an unsent edit into the composer requires the matching displayed path and never performs a second navigation.
- Processes are spawned **lazily**: sessions restored from `state.json` start as
  `dormant` (or `suspended` when explicitly closed), and `dormant` sessions spawn on first `snapshot()` / `command()`. A process that exits
  unexpectedly turns the session `exited`; the next snapshot/command respawns it
  with `--session-id <ompSessionId>`. omp-ws shutdown closes each child's stdin and
  waits (≤10 s, then SIGTERM) — omp drains and persists on stdin EOF.
- Extension UI: `rpc-ui` mode (not `--no-ui`) so hooks such as the user's
  `ask-dangerous-bash.ts` confirmation dialogs reach the browser. Presentation
  requests (`notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`) are
  forwarded as omp frames; answerable ones (`select`, `confirm`, `input`, `editor`,
  `ask`, `form`) are tracked in `pendingUi` until answered or cancelled (`method:"cancel"`,
  `targetId`). The first answer wins (browser tab or Feishu); later answers fail with
  code `ui_already_answered`.

### Display transcript

The server is the source of truth for display: history loaded at spawn plus every
`message_end` appended (each `message_end` produces `{kind:"message"}` with the next
`index`). `message_update` deltas are applied with `applyAssistantDelta` to the
in-flight assistant message (`snapshot.streaming`) and forwarded as omp frames, so a
browser that subscribes mid-stream gets the partial message in its snapshot and then
applies the following deltas itself. Snapshots carry the last 200 messages;
`older_messages` pages backwards. All forwarded messages/frames go through
`slimMessage` / `slimFrame`. On the browser WebSocket, rows are further cut to what a
collapsed transcript draws (`src/server/wire.ts`): tool output keeps a head and the
tail that carries the exit status, tool-result images/details and compaction blocks
are dropped, long tool-call string arguments are cut; cut rows say so (`elided`,
`argsElided`), and expanding one fetches the session's full row with `tool_detail`.
Frames of 1 KiB or more are sent with permessage-deflate. The browser keeps the last
transcripts of recently left sessions and shows one read-only while its fresh
snapshot loads.

### Status derivation

`waiting` if `pendingUi` non-empty; else `running` if the agent is streaming
(`agent_start` without terminal `agent_end`), a tool runs, compaction runs, or
`get_state.isSettled === false`; else `idle`. `session_settled` → refresh state.

### Prompt routing (`{type:"prompt"}`)

1. `/link`, `/unlink` (and any `hub.registerCommand` name) are intercepted.
2. `/queue <text>` → follow-up of `<text>`.
3. Supported text commands and regular messages use omp `prompt`. Running: `streamingBehavior` = `mode ?? "steer"`. Terminal-only selectors need explicit browser/RPC behavior; sending their spelling as a prompt is not a substitute.
4. The command resolves on the omp `prompt` response (admission), not on turn end. Native submissions include `promptId` in the command result; subscribers can match the forwarded `prompt_result.id` to distinguish queued/steered inputs. Local workspace actions do not have native tickets.

## Canvas (host tool)

`canvas_show` is registered with `set_host_tools` (`loadMode: "essential"`):

```json
{ "name": "canvas_show", "label": "Canvas",
  "description": "Show an HTML document in the canvas pane next to the chat in the user's omp-ws browser workspace. Pass `html` (a complete, self-contained document: inline CSS/JS, CDN scripts allowed) or `path` (an .html file; the canvas then live-reloads whenever the file changes and resolves relative asset URLs against its directory). Use it for dashboards, charts, reports, tables, diagrams. Each call replaces the canvas.",
  "parameters": { "type": "object", "additionalProperties": false,
    "properties": { "html": {"type":"string"}, "path": {"type":"string","description":"Absolute or session-cwd-relative path of an .html file"}, "title": {"type":"string"} } } }
```

- Exactly one of `html` / `path` (else `host_tool_result` with `isError: true`).
- Each session gets a random 32-byte base64url **canvas token** (persisted). The
  document is served at `/canvas/<token>/` and, in `path` mode, sibling assets at
  `/canvas/<token>/<relative path>` (resolved inside the file's directory; `..`
  escapes rejected). The token is the capability: no cookie is needed (the iframe
  runs sandboxed in an opaque origin and would not send cookies anyway).
- Responses under `/canvas/` carry `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads`
  so canvas JS can never read workspace cookies or call the API with them.
- Inline `html` is stored in `<stateDir>/canvas/<id>.html`. `path` mode watches the
  file (`fs.watch`, 150 ms debounce) and bumps `version` on change.
- Every update emits `{kind:"canvas", canvas}`; the tool result text is
  `Canvas updated (v<N>): <title>. The user sees it in the canvas pane.`

## Workspace system prompt

Appended with `--append-system-prompt` (keep it short; user config stays primary):

> You are running inside omp-ws, a browser workspace. The user reads your replies
> rendered as Markdown (GFM, KaTeX math with `$…$`/`$$…$$`, highlighted code).
> Link local files so they open in the workspace viewer: `[app.py:42](/abs/path/app.py:42)`,
> `[range](/abs/path/app.py#L10-L20)`, cwd-relative paths work too; link diffs as
> `[changes](diff:HEAD:path/to/file)` or `[commit](diff:<sha>)`. Embed local images
> with `![alt](/abs/path.png)`. Use the `canvas_show` tool for rich HTML output
> (dashboards, charts, reports).
> Workspace moves change the session directory only. Despite any session-transfer notice, do not assume project files moved; verify paths before using them.

## REST routes

REST request bodies are limited to 64 KiB. State-changing routes require
`Content-Type: application/json` and pass the Origin check below. Successful API responses are not cacheable.

| Method + path | Body / query | Result |
| --- | --- | --- |
| `GET /api/health` | – | `{ ok: true, version }` (no auth) |
| `POST /api/login` | `{ password }` | sets cookie; `{ ok: true }` / 401 |
| `POST /api/logout` | – | clears cookie |
| `GET /api/me` | – | `{ authenticated, passwordRequired }` (no auth) |
| `GET /api/sessions` | – | `SessionSummary[]` |
| `GET /api/sessions/:id/snapshot?messages=N` | – | `SessionSnapshot`: the in-memory transcript without spawning `omp` (so a dormant session stays dormant); `N` keeps the last N rows and sets `hasMore`; 404 `{error, code:"not_found"}` for an unknown id |
| `POST /api/sessions` | `CreateSessionRequest` | `SessionSummary` (409 if `resumeSessionId` already registered) |
| `DELETE /api/sessions/:id` | – | `{ ok: true }` |
| `GET /api/presets` | – | `PresetsResponse` (from `~/.omp/agent/config.yml`; `recentCwds` from the workspace and terminal session store) |
| `GET /api/omp-sessions` | – | Unregistered conversations, newest first; `held` is true for a held lease and null when ownership is unknown. |
| `GET /api/fs/list?path=` | dir path (`~` expanded) | `DirListing` (sorted: dirs first, then name) |
| `POST /api/fs/mkdir` | `{ parent, name }` | 201 `{ path }` for one new child of an existing directory, 409 if already present |
| `GET /api/fs/read?path=` | file path | `FileContent` (text ≤ 2 MiB inline, else `truncated`; images → `kind:"image"`) |
| `GET /api/fs/raw?path=` | file path | Original bytes with `nosniff` and sandbox CSP; HTML/SVG are text unless `render=1`. `download=1` takes precedence and sends an attachment with the original filename. |
| `GET /api/git/status?cwd=` | – | `GitStatus` (404 outside a repo) |
| `GET /api/git/diff?cwd=&rev=&path=` | `rev` optional (`HEAD` = worktree vs HEAD; `<sha>` = that commit's patch; `a..b` = range), `path` optional | `GitDiff` (≤ 4 MiB) |
| `GET /canvas/<token>/[asset]` | – | canvas document / asset (token auth, sandbox CSP) |
| `GET /*` | – | SPA (`dist/web/index.html` + assets) |

Paths are absolute after `~` expansion; relative paths are rejected with 400 for fs
routes (the browser resolves cwd-relative links against the session cwd before
calling). Git is invoked with `Bun.spawn(["git", "-C", cwd, ...])`, never through a
shell. Access is otherwise unrestricted: whoever is authenticated already controls
an agent with a shell on this machine.

## Security

- Default listen `127.0.0.1:6007`. Listening on a non-loopback address requires a
  password (`--password` prompts hidden, or `OMP_WS_PASSWORD`); startup fails
  otherwise. With a password, every route except `/api/health`, `/api/me`,
  `/api/login`, `/canvas/<token>/…` and static SPA assets requires the auth cookie;
  the WS upgrade too.
- Cookie `omp_ws_auth`: `HttpOnly; SameSite=Strict; Path=/` (+ `Secure` when the
  request came over https / `X-Forwarded-Proto: https`), value = random session
  token held in memory (logins reset on restart). Password compare in constant time;
  5 failed logins per IP per minute → 429.
- **Even without a password** (loopback), drive-by protection is mandatory because
  any web page the user visits can reach `127.0.0.1`:
  - Host check: `Host` must be a loopback name/IP (`localhost`, `127.0.0.1`, `[::1]`)
    with any port, or a host listed in `--allowed-host` / the listen host itself.
    Otherwise 421. (Blocks DNS rebinding.)
  - Origin check for the WS upgrade and every non-GET route: `Origin` must be
    absent (non-browser clients) or equal to `http(s)://<Host>`. Otherwise 403.
- Secrets (Feishu app secret) live in `<stateDir>/secrets/*.env` (mode 600), never
  logged or sent to the browser.

## `omp-ws-ctl`

`src/cli/` is a client of the REST/WS contract above (see [CTL.md](CTL.md)); the
server needs nothing special for it beyond the snapshot route. Every omp child
gets three extra environment variables so a tool inside a session can find the
workspace it runs in: `OMP_WS_SESSION_ID` (the workspace session id, added
per child in `session.ts`), `OMP_WS_URL` and `OMP_WS_STATE_DIR` (from
`main.ts`). `OMP_WS_SESSION_ID` is what `omp-ws-ctl … self` and `watch`'s
default self-exclusion use.

## Persistence

`<stateDir>` = `--state-dir` or `~/.omp-ws`:

- `state.json`: `{ version: 1, sessions: [{ id, ompSessionId, cwd, preset?, model?, thinkingLevel?, launchPending?, name?, createdAt, lastActivityAt, lastAssistantAt?, canvasToken, canvas?: { title?, path?, version } }] }`,
  written atomically (tmp + rename), debounced 500 ms.
- `canvas/<id>.html`: last inline canvas.
- `feishu.json`: Feishu links (`{ links: [{ chatId, sessionId, linkedAt }] }`).
- `secrets/feishu.env`: `FEISHU_APP_ID`, `FEISHU_APP_SECRET`, optional `FEISHU_DOMAIN` (`feishu` | `lark`).

## Feishu bridge

Enabled when `secrets/feishu.env` exists (unless `--no-feishu` is set); uses
`@larksuiteoapi/node-sdk` long connection (`WSClient`, no public callback URL), bot
in p2p or group chats.

- Linking: `/link` typed in a web session → the hub returns a one-time 6-character
  code valid 10 min (`Send "/link ABC123" to the omp-ws bot in Feishu`). Sending
  `/link ABC123` to the bot binds that chat to the session (one session per chat;
  re-linking moves it). `/unlink` in either place removes the link.
- Bot commands: `/link <code>`, `/unlink`, `/status`, `/abort`, `/restart`, `/sleep`, `/sessions`
  (list with titles/status). Other text → `prompt` (steer while running), images
  attached to the message are downloaded and passed as `images`.
- Output: one interactive card per turn (user prompt, streaming reply Markdown,
  compact tool-activity lines, status footer, Abort button), updated with
  `im.message.patch` at most every 500 ms and on turn end; content trimmed to stay
  under Feishu's card size limit (keep the tail, note the cut). Final state adds a
  link to the web session when `hub.publicUrl()` is known.
- Pending UI requests: `confirm`/`select`/simple `form` (radio, checkbox, select,
  text inputs) become card form elements; submitting answers through
  `command({type:"ui_response"})`. Anything not representable shows "Answer in the
  web workspace". The first answer wins (see Process model).
- Only messages from linked chats are acted on; unknown chats get a short help text.

## Checks

- `bun run check` (tsc, strict) and `bun test` must pass.
- Tests never call real models or Feishu: the RPC client/session tests use
  `test/fixtures/fake-omp.ts`, a scripted stand-in speaking the RPC protocol;
  Feishu tests inject a fake Lark client.
