# Feishu bridge setup

The bridge connects omp-ws sessions to Feishu chats over the SDK's **long
connection** (WebSocket): no public callback URL, no reverse proxy. It is
enabled automatically when `<stateDir>/secrets/feishu.env` exists (default
state dir: `~/.omp-ws`).

## 1. Create the app in the Feishu developer console

1. Open <https://open.feishu.cn/app> (Lark: <https://open.larksuite.com/app>)
   and create a **Custom App** (企业自建应用).
2. Note the **App ID** (`cli_…`) and **App Secret** from *Credentials & Basic
   Info* (凭证与基础信息).

### Enable the bot

*Add Features* (添加应用能力) → enable **Bot** (机器人).

### Permissions (API scopes)

*Permissions & Scopes* (权限管理) → add exactly these scopes (what the code
calls):

| Scope | Used for |
| --- | --- |
| `im:message` | receiving chat messages (`im.message.receive_v1`) |
| `im:message:send_as_bot` | sending/patching cards and text replies (`im.v1.message.create` / `im.v1.message.patch`) |
| `im:resource` | downloading images attached to messages (`im.v1.messageResource.get`) |

### Events — long connection

*Events & Callbacks* (事件与回调) → *Event Configuration*:

1. Set the subscription mode to **Long Connection** (使用长连接接收事件). Do
   **not** configure a request URL.
2. Subscribe to the event **`im.message.receive_v1`** (接收消息).

### Card callbacks — long connection

Still under *Events & Callbacks* → *Callback Configuration* (回调配置): set the
card interaction callback (`card.action.trigger`) to **Long Connection** as
well. Button presses and form submits on the bridge's cards arrive over the
same WebSocket; the bridge answers them in-band (toast + card update).

### Publish

Create a release under *Version Management & Release* (版本管理与发布) and get
it approved so the bot is visible in your tenant. Then add the bot to a p2p
chat (search its name in Feishu) or invite it into a group.

## 2. Configure omp-ws

```sh
umask 077
mkdir -p ~/.omp-ws/secrets
touch ~/.omp-ws/secrets/feishu.env && chmod 600 ~/.omp-ws/secrets/feishu.env
cat > ~/.omp-ws/secrets/feishu.env <<'EOF'
FEISHU_APP_ID=cli_xxxxxxxxxxxxxxxxx
FEISHU_APP_SECRET=your-app-secret
# Optional: "feishu" (default, open.feishu.cn) or "lark" (open.larksuite.com)
#FEISHU_DOMAIN=feishu
EOF
```

The bridge **refuses to start** when the file is group/world readable (it logs
a warning telling you to `chmod 600` it). Remove the file (or keep it absent)
to disable the bridge. Restart omp-ws after changing it.

## 3. Link a chat to a session (`/link` flow)

1. In the **web workspace**, open the session you want on your phone and type
   `/link` into its chat input. The workspace replies with a one-time code,
   e.g. `Send "/link AB23CD" to the omp-ws bot in Feishu (valid for 10 minutes).`
   Minting another code replaces the old one; `/unlink` also revokes an outstanding code.
2. In **Feishu**, send `/link AB23CD` to the bot (p2p chat or a group the bot
   is in). The chat is now bound to that session — one session per chat;
   re-linking moves the binding and the old chat's card stream stops.
3. `/unlink` (in the Feishu chat or as `/unlink` in the web session) removes
   the link.

### Bot commands

| Command | Effect |
| --- | --- |
| `/link <code>` | bind this chat to the session that minted the code |
| `/unlink` | remove this chat's link |
| `/status` | linked session title, status, model, context usage, cwd |
| `/model [search]` | list matching models (aliases `/models`, `/switch`); the current one is marked |
| `/model <number>` or `/model provider/id[:thinking]` | switch the linked session's model for this session only (nothing persisted) |
| `/abort` | abort the running turn |
| `/restart` | restart the linked session's omp process in place |
| `/sleep` | stop the linked session's omp process while keeping it parked in the sidebar |
| `/wake` | wake a closed (`suspended`) session's omp process |
| `/sessions` | list workspace sessions with status |
| anything else | sent to the session as a prompt (steers a running turn); images are attached |

Each agent turn renders as one interactive card: the user prompt, the
streaming reply (Markdown), compact tool-activity lines, a status footer and an
**Abort** button while running (updated at most every 500 ms). Dialogs the
agent raises (confirm / single select / simple forms) render as card buttons
and form elements; anything richer shows "answer in the web workspace". When
omp-ws runs with a public URL, the finished card links back to the web session.
