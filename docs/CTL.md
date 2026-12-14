# omp-ws-ctl

A small CLI that monitors and drives the sessions of a running omp-ws server. The
typical caller is an agent's bash tool inside another omp-ws session (reached from
Feishu), so the default output is compact plain text, one fact per line; `--json`
prints the raw structures for scripts.

```bash
ln -sf ~/omp-ws/src/cli/ctl.ts ~/.local/bin/omp-ws-ctl     # no bun link needed
omp-ws-ctl list
omp-ws-ctl tail 'Loop导读' -n 20
omp-ws-ctl send 'Loop导读' 'summarize what you did' --wait
```

## Connection

| What | `--flag` | env | default |
| --- | --- | --- | --- |
| server | `--url` | `OMP_WS_URL` | `http://127.0.0.1:6007` |
| state dir | `--state-dir` | `OMP_WS_STATE_DIR` | `~/.omp-ws` |
| password | never pass via argv | `OMP_WS_PASSWORD` | `<state-dir>/secrets/server.env` (`OMP_WS_PASSWORD=…`) |
| omp transcripts | `--omp-sessions-dir` | `OMP_SESSIONS_DIR` | `~/.omp/agent/sessions` |

The CLI logs in when the server asks for a password, keeps the cookie in memory
only, and revokes it with `/api/logout` on exit (`watch` too, on SIGINT/SIGTERM).
The password, cookie and token are never printed; unexpected API errors pass
through a redactor first. Loopback requests bypass `HTTP(S)_PROXY` / `ALL_PROXY`
(omp's bash environment sets them).

Every command accepts `--json`. Exit codes: **0** ok, **1** error, **2** usage or
ambiguity, **3** timeout, **4** a dialog is waiting (only `send --wait`).

## Naming a session

`<session>` is `self` (`$OMP_WS_SESSION_ID`, set for every omp child), an exact id,
an id prefix of ≥4 characters, an exact title (case-insensitive), or a unique
title substring. Several matches are an error that lists the candidates — never a
silent pick:

```text
omp-ws-ctl: "Alph" matches 2 sessions:
  0538f9b6 dormant Alphabet soup
  cbbc0df9 dormant Alpha Session
```

## Read

| Command | What it prints |
| --- | --- |
| `list` | one line per session: `id8 · status · title · flags · model · cwd · ages`; running first, then newest activity |
| `status <s>` | id, status, omp session id, cwd, model/thinking, context %, last activity, run age, tools, subagents, queue, pending dialogs, streaming text, error |
| `tail <s> [-n N] [--full] [--wake]` | last N transcript rows (default 10): user/assistant text, `→ tool: label`, tool results clipped to 2 lines unless `--full` |
| `ui <s>` | pending dialogs, each with the exact `answer` invocation |
| `model <s> [query]` | matching models, current marked; `model <s> provider/id[:thinking]` switches |
| `subagents <s>` | subagent ids, status and labels |
| `subagent <s> <id> log [--from-byte B] \| steer <msg> \| cancel` | subagent transcript / control |

Markers in `list`: `★` self, `⚭` linked to a Feishu chat, `ui:N` pending dialogs,
`q:N` queued inputs, `ephemeral` for a scratch session.

`status`, `tail`, `ui`, `answer` … read the `GET /api/sessions/:id/snapshot`
route, which never spawns omp: looking at a dormant session leaves it dormant.
A server older than that route is diagnosed up front (`server lacks
/api/sessions/:id/snapshot — restart omp-ws`).

### Offline tail

A dormant session has no process, so the server holds no transcript for it. `tail`
then reads the omp session file **read-only**: `<root>/*/*_<ompSessionId>.jsonl`,
tail bytes only (up to 4 MiB), walking `parentId` from the last complete entry
with an `id`. This reconstructs the last appended branch, not a separate live cursor. The output is labelled
`(offline: from session file, process not running)`. `--wake` starts the process
first instead.

`model` queries and `subagent … log` use native RPC and can start a dormant process;
`list`, `status`, `ui`, plain `tail`, `subagents` and observation-only `watch` do not.

## Act

```bash
omp-ws-ctl send <s> 'text'                 # followUp while running, a new turn while idle
omp-ws-ctl send <s> --mode steer 'change direction'
omp-ws-ctl send <s> --wait --timeout 1800  # print the final reply of that turn
echo 'text' | omp-ws-ctl send <s>          # stdin when no text argument
omp-ws-ctl answer <s> --yes                # oldest dialog; --id ui_2 for another
omp-ws-ctl answer <s> --field go=yes --field note=hello
omp-ws-ctl answer <s> --choose 2 --choose 5    # select/checkbox, repeatable
omp-ws-ctl abort <s> [--restore-queue]
omp-ws-ctl restart <s> | sleep <s> | wake <s>
omp-ws-ctl rename <s> new-title
omp-ws-ctl fold <s> | unfold <s>           # sidebar only; never starts or stops omp
omp-ws-ctl new --cwd ~/proj --name try --model provider/id --thinking high
```

- `send` refuses `self` without `--allow-self` (an agent prompting itself loops).
- Prompt/restart/suspend carry the stale-session guard (`expectedSessionId`,
  `expectedHistoryToken`) from a fresh `/api/sessions` read, exactly like the
  Feishu bridge, so input prepared before a history edit cannot land on the new path.
- `send --wait` prints the reply, or a pending dialog and exit 4
  (`--wait-through-dialogs` keeps waiting instead). Completion is the native
  `prompt_result` with the `promptId` returned at admission, **not** the first `agent_end`.
  It follows the prompt through input rewrites, steering, and queued follow-ups; a
  locally completed command needs no agent turn. A timeout does not cancel the prompt.
- `answer`: `--yes/--no` (confirm), `--choose` (select), `--text`/stdin
  (input/editor), `--answer q1=2 --custom q2=text` (ask), `--field k=v` (form),
  `--cancel`, or `--raw '<UiResponse JSON>'`. Anything that does not apply to the
  request is exit 2 with the valid options listed.

## watch

Opt-in, never auto-started, never daemonized.

```bash
omp-ws-ctl watch --on done,error --session 'Loop导读'
omp-ws-ctl watch --notify-session self --once
omp-ws-ctl watch --exec 'notify-send omp-ws "$OMP_WS_EVENT_TITLE"'
```

One line per event (`HH:MM:SS kind id8 title: detail`), or JSONL with `--json`.

| Kind | When |
| --- | --- |
| `done` | running/waiting → idle (with a ≤300-char excerpt of the reply) |
| `waiting` | entered waiting, or a new pending dialog |
| `error` / `exited` | new error / the process exited |
| `started` | running from idle/dormant/suspended |
| `stalled` | running with no progress for `--stall-after` (default 15m) |
| `slept` / `woke` | only when selected with `--on` |

Filters: `--on …` (default `done,waiting,error,exited,stalled`; `all` for every
kind), `--session S` and `--exclude S` (repeatable). `$OMP_WS_SESSION_ID` and the
`--notify-session` target are always excluded unless `--include-self`.
`--dedupe` (10s) suppresses a repeated `(session, kind)`, `--once` exits after the
first match, `--timeout SEC` exits 3. A closed socket (server restart) reconnects
with backoff and re-baselines, so the catch-up is not reported as events.

`--notify-session S` sends the events of a `--notify-batch` window (default 5s) as
one `followUp` prompt to that session; `--exec CMD` runs `sh -c CMD` once per
event with `OMP_WS_EVENT` (JSON), `OMP_WS_EVENT_KIND`, `OMP_WS_EVENT_SESSION`,
`OMP_WS_EVENT_TITLE` in the environment — event data is never interpolated into
the command text.
Hooks are serialized and limited to 60 seconds with GNU `timeout`. `--once` drains
the matching event's hooks; terminating a watcher cancels unfinished hooks and
discards its unsent notification batch.

## Design notes

- `src/cli/` imports the shared contract (`src/shared/`) and the Feishu bridge's
  form parser (`src/feishu/form-html.ts`) so both clients answer `form` dialogs by
  the same rules. No new dependencies.
- `TurnTracker` draws the session's current card. `send --wait` instead captures
  the final assistant row at yield and uses the native prompt ticket to identify
  its own result. With older servers lacking tickets, it approximates using the
  authored user/skill row and a yield; identical concurrent prompts or arbitrary
  rewrites cannot be distinguished on those servers.
- `main()` takes its IO by injection, so the tests run the real CLI in-process
  against an in-process server with `test/fixtures/fake-omp.ts`.
