# omp-ws

A self-hosted **browser workspace for [omp](https://github.com/can1357/oh-my-pi)** (oh-my-pi), with an optional **Feishu (Lark) bridge** so you can talk to your agent from your phone.

Each workspace session drives an official `omp --mode rpc-ui` child process over JSONL. It uses omp's configured providers, skills, hooks, guards and session storage. The browser is an RPC client, **not a terminal emulator**: it forwards prompts and implements its own controls for interactive commands.

Inspired by [pycodex](https://github.com/Randomizez/pycodex)'s browser workspace, rebuilt natively for omp.

## Features

- **Multi-session workspace** — session sidebar with status/unread dots, create sessions in any directory with any model preset, rename, close, deep links (`#<session-id>`), phone layout.
- **Working directories** — choose **+ folder** in the subfolder browser to create and enter a directory. To move a saved conversation, use the folder-arrow button on its sidebar row, choose a directory, then **Move here**. History, workspace URL and Feishu binding follow the session. Project files stay put; relative links resolve in the new directory. Wait for running tasks and dialogs to finish first. The idle process restarts in the new directory; sleeping sessions stay asleep. Requires an omp version supporting `session pack` and `session unpack --cwd`.
- **Full chat surface** — streaming Markdown (KaTeX math, highlighted code), collapsed thinking blocks, compact tool-call rows with live spinners, steer or queue input while the agent runs (Enter = steer, Alt+Enter = queue, Esc = take queued input back), abort, queue chips, image paste, slash-command completion, model picker and thinking-level switch per session, context % and compaction.
- **Manual skills** — click **skills** above the chat or enter `/skills [search]` to browse commands exposed by the current session. Pick one to prepend `/skill:<name>` to your draft, keep any attachments, then send. You can also type `/skill:<name> your request` directly or complete a skill name with Tab (e.g. `/arx` → `/skill:arxiv`).
- **Edit and resend** — hover over your message and choose **Edit** (on touch screens, tap it directly). Change the text or leave it as-is. **Send** moves back to just before that message in the **same omp session** and sends it with its original attachments. The old replies stay in the session tree; editing does not create another entry in **Resume**. **Cancel** leaves history and the regular composer draft untouched.
- **Recover an unsent edit** — if navigation completed but the edit was not sent, choose **Reload history** and check the active path. **Move edit to input** restores the text and images to an empty composer. Send it as a new message only if the branch ends where you intended. If delivery is unknown, inspect history instead of resending.
- **Interactive dialogs** — omp's `ask` forms, confirms, selects and inputs (including hook approval dialogs such as dangerous-bash confirmation) render in the browser; first answer wins across browser tabs and Feishu.
- **Live HTML Canvas** — the agent gets a `canvas_show` tool: dashboards, charts and reports render in a sandboxed pane next to the chat; `path` mode live-reloads the canvas whenever the file changes.
- **Collapsible desktop board** — use the arrow next to Canvas to hide the right panel and the right edge to bring it back. File and diff links reopen Viewer; background Canvas updates leave a hidden preview alone. The desktop layout is remembered in this browser, independently of the phone switch.
- **Local links** — chat and Markdown previews open folders in Files and files in Viewer. Use `[notes](<notes/实验 记录.md>)` or `%20` for spaces; `#L40-L51` jumps to the source lines. If a relative path repeats the project name, the original wins; only a missing path is retried without that prefix.
- **File / Git viewers** — browse the session's directory, view files with syntax highlighting and line anchors, rendered Markdown, images, git status and diffs. Links like `[app.py:42](/abs/path/app.py:42)` or `[changes](diff:HEAD:src/app.py)` in agent replies open the viewer at the right place. Select text in a viewer → **Insert into chat**.
- **Markdown math** — Viewer’s **rendered** tab typesets KaTeX formulas (`$x$`, `$ x $`, `\(x\)`, `$$…$$`, `\[…\]`), standalone `equation`/`align`/`gather` environments, and `math`, `latex` or `tex` fences. Switch to **source** for the original Markdown. Unsupported formulas stay readable as text.
- **Subagents** — watch omp subagents (progress, transcript), steer or cancel them from the browser.
- **Feishu bridge** — link any chat to a session with `/link`; turns stream into interactive cards (reply Markdown, tool activity, Abort button), simple forms are answerable from the card, images you send become image input.

## Requirements

- [Bun](https://bun.sh) ≥ 1.4
- [omp](https://github.com/can1357/oh-my-pi) on `PATH` (tested with v19.4.2), already configured (`omp` works in a terminal)

## Quick start

```bash
git clone https://github.com/Chenruishuo/omp-ws.git
cd omp-ws
bun install
bun run start            # builds the web bundle, then serves http://127.0.0.1:6007
```

Open <http://127.0.0.1:6007>, click **new**, pick a directory and a model preset — presets and models come straight from your `~/.omp/agent/config.yml` and `models.yml`.

## CLI

```text
omp-ws [options]
  --listen <host:port>   Listen address (default 127.0.0.1:6007)
  --password [value]     Require a password (hidden prompt without a value; or OMP_WS_PASSWORD)
  --state-dir <dir>      Workspace state (default ~/.omp-ws)
  --allowed-host <host>  Extra allowed Host header values (repeatable)
  --omp <path>           omp executable (default: omp on PATH)
  --public-url <url>     Public base URL used in Feishu card links
  --no-feishu            Disable the Feishu bridge
```

Run it any way you like, e.g. `bun src/server/main.ts --listen 127.0.0.1:6007`, or link the `omp-ws` bin: `bun link` in the repo, then `omp-ws`.

### `omp-ws-ctl`: drive the sessions from a shell

`omp-ws-ctl` lists, inspects and drives the sessions of a running omp-ws server — built for an agent's bash tool, so its output is compact plain text (and `--json` for scripts):

```bash
ln -sf ~/omp-ws/src/cli/ctl.ts ~/.local/bin/omp-ws-ctl
omp-ws-ctl list                                  # every session, running first
omp-ws-ctl tail 'Loop导读' -n 20                  # last transcript rows (offline for dormant sessions)
omp-ws-ctl status self                           # tools, subagents, queue, dialogs, context %
omp-ws-ctl send 'Loop导读' 'do X' --wait           # relay to another session, print its reply
omp-ws-ctl answer self --yes                      # resolve a pending dialog
omp-ws-ctl watch --notify-session self            # events: done/waiting/error/exited/stalled
```

Full reference and design notes: [docs/CTL.md](docs/CTL.md).

### Remote access

Listening on a non-loopback address **requires a password** (refused otherwise). Even on loopback, omp-ws enforces Host and Origin checks against DNS-rebinding and cross-site requests. The recommended remote setup is an SSH tunnel:

```bash
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:6007:127.0.0.1:6007 your-usual-ssh-host
```

Keep the tunnel running, then open <http://127.0.0.1:6007> on the **same device**. On a phone, configure a local forward with the same addresses in your SSH client. Use your usual VPN, gateway and SSH account; the workspace's private IP does not need to accept browser traffic.

The password authenticates access; plain HTTP does not encrypt the password, cookie, files, or chat. Use the tunnel or a trusted HTTPS reverse proxy on a shared network. An authenticated user controls an agent with a shell on the host.

## Feishu bridge

1. Create a self-built app in the [Feishu developer console](https://open.feishu.cn), enable the Bot capability, grant the scopes listed in [docs/FEISHU.md](docs/FEISHU.md), and enable **long-connection** event subscription with `im.message.receive_v1` (no public callback URL needed).
2. Save credentials (and `chmod 600` the file):

   ```bash
   mkdir -p ~/.omp-ws/secrets
   cat > ~/.omp-ws/secrets/feishu.env <<'EOF'
   FEISHU_APP_ID=cli_xxx
   FEISHU_APP_SECRET=xxx
   EOF
   chmod 600 ~/.omp-ws/secrets/feishu.env
   ```

3. Restart omp-ws, type `/link` in a web session, and send the shown `/link ABC123` to your bot in Feishu. `/unlink` (either side) unbinds; `/status`, `/model`, `/sessions`, `/abort`, `/restart`, `/sleep` work in the chat; any other text is a prompt (steers the agent when it is already running).

Full setup details: [docs/FEISHU.md](docs/FEISHU.md).

## How it works

```text
Browser ── WebSocket /ws + REST ──▶ omp-ws (Bun) ── stdio JSONL RPC ──▶ omp --mode rpc-ui   (one per session)
Feishu  ── Lark long connection ──▶ feishu bridge ─┘        │
                                                            ├ host tool canvas_show → /canvas/<token>/
                                                            └ file & git viewers    → /api/fs/*, /api/git/*
```

- Sessions persist in `<state-dir>/state.json` and are restored dormant (or `suspended` if closed via Sleep / `/sleep`, which stops the omp child to free memory/GPU while keeping the session parked in the sidebar without auto-spawning on click); a dormant omp child is spawned on first use and respawned (resuming the same omp session) after a crash. Conversation history lives where omp keeps it; closing or removing a workspace session never deletes the omp transcript. The new-session dialog lists your recent omp conversations (from `~/.omp/agent/sessions`, terminal ones included) — pick one to resume it in the workspace; sessions currently held by a running omp process are shown grayed out.
- The canvas is served under an unguessable per-session token URL with a sandbox CSP, so canvas JavaScript can never reach the workspace API or cookies.
- Design and wire contracts: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); omp's RPC reference: `omp read omp://rpc.md`.

## Development

```bash
bun run check        # tsc, strict
bun test             # no network, no real model calls (scripted fake omp)
bun run build:web    # bundle the SPA into dist/web/
bun test/fixtures/web-mock.ts 6010   # UI playground against a scripted session
```

## Scope

Deliberately not included (yet): multi-machine router / peer profiles, remote-terminal "External Call", embedded VS Code, UI self-customization, voice input. omp itself already covers much of this (`/collab`, `omp auth-gateway`, SSH tooling).

## Known limitations (v0.1)

- Interactive terminal keys, full-screen `/tree`, and custom TUI widgets are not mirrored. Use the native CLI for terminal-only workflows; don't open the same session in two writers. RPC-supported commands and supported extension dialogs still go through omp.
- Sending an edit requires an idle conversation with no queued input. It follows the CLI's `/tree` navigation, not `/rewind` or `/branch` (which create a separate session). Previous paths remain accessible in the CLI's `/tree`; files and tool side effects are not rolled back. Edit uses omp 19.4.2's unpaged `get_entries` RPC, which cannot return a tree larger than 64 MiB.
- In omp 19.4.2, navigating to a skill/collaboration prompt that is itself the current leaf can report success without moving. In that case **Send** refuses to replay it rather than duplicating the prompt or creating a new session.
- Feishu event dedupe is in-memory (last 500 message ids): a bridge restart inside Feishu's redelivery window can turn one message into two prompts.
- The subagent drawer loads a transcript when opened; it does not tail it live while open.
- Session snapshots cap at 200 messages but not at a byte budget. Tool output, tool-result images and long tool arguments are cut on the browser wire and loaded on expand, but a transcript of very long assistant replies still makes the first paint heavy.
- The login rate limit keys on the TCP peer address: behind a reverse proxy all users share one bucket (`X-Forwarded-For` is deliberately not trusted).
- A linked Feishu **group** chat lets every member drive the session — that agent has a shell on the host; link private chats unless the whole group is trusted.

## License

MIT
