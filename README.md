# AI Agent Office

> 中文版：[README.zh-TW.md](./README.zh-TW.md)

Turns "monitor my AI coding agents" into a cute office scene: each agent is a character walking
around a room, with a speech bubble showing what it's doing right now and a click-to-open panel
listing its tasks. Everything comes from the state files each agent writes locally, updated live.

## What it monitors

| Station | Data source |
|---|---|
| Claude Code (one per session) | `~/.claude/sessions/`, `~/.claude/tasks/` |
| Claude Code background jobs | `~/.claude/jobs/` |
| Claude Code in-session sub-agents (Task/Agent tool) | `.data/subagents.jsonl` (via Claude Code hooks, see below) |
| Codex (Claude Code's codex plugin) | `~/.claude/plugins/data/codex-openai-codex/state/` |
| Codex CLI (run directly via `codex`) | `~/.codex/sessions/` |

Resident agents (Claude Code, Codex) stand at their own desks; transient background jobs and
in-session sub-agents walk in on spawn and leave when done.

### Scope: background jobs and in-session sub-agents

Every source above ends up as a state file or event log the monitor reads:

- ✅ Shown: Claude Code sessions, `~/.claude/jobs/` daemon jobs, `/codex:rescue --background`
  and other codex plugin jobs, native `codex` CLI runs, and — since sub-agents leave no state
  file of their own — Task/Agent tool sub-agents (scout / executor / verifier, etc.) captured
  via a Claude Code hook.

#### In-session sub-agents: how they're captured

Sub-agents run *inside* the parent Claude Code process and never write their own state file, so
no collector can read them off disk directly. Instead, a Claude Code hook (`hooks/record.mjs`)
appends a small event to `.data/subagents.jsonl` on three hook events (plus four session-level
events, below), and `server/collectors/claudeSubagents.ts` reads that log incrementally.

**Install the hook globally (recommended)** so it fires for every Claude Code session, in any project:

```bash
npm run hooks:install                          # register in ~/.claude/settings.json
node hooks/install.mjs install --dry-run       # preview per-event changes, write nothing
npm run hooks:uninstall                        # remove only this tool's hook entries
```

The installer only touches entries whose command is exactly `node "<this repo>/hooks/record.mjs"`
(the absolute path of *this* checkout): it appends its own matcher-group to each event and leaves
every other hook, key, and key order untouched (your existing hooks on the same events keep running).
Another tool's `…/hooks/record.mjs` is never modified or removed. Running it again is a no-op.
**If you move the repo**, run `npm run hooks:uninstall` from the old location first (or delete the
old entries by hand): an entry pointing at the old path is treated as someone else's and left alone,
and the installer only prints a notice about it. A stale entry is mostly harmless — `node` just exits
non-zero on a missing file, and the hook is async. Before every write it copies the original to
`settings.json.aim-backup-YYYYMMDD-HHmmss` next to it, then replaces the file atomically (temp file +
rename). If the file is not valid JSON, or `hooks` is not an object, it aborts and writes nothing.
Uninstall removes only these entries (plus any group / event / `hooks` object left empty by that).
To target another file use `--settings <path>` or `AIM_SETTINGS_PATH`.

Manual registration, for reference (same entries the installer writes; can also go in a project's
`.claude/settings.local.json` if you only want specific projects):

```json
{
  "hooks": {
    "SubagentStart": [{ "matcher": "", "hooks": [
      { "type": "command", "command": "node \"C:/lab/AI_monitor/hooks/record.mjs\"", "async": true, "timeout": 5 }
    ]}],
    "SubagentStop": [{ "matcher": "", "hooks": [
      { "type": "command", "command": "node \"C:/lab/AI_monitor/hooks/record.mjs\"", "async": true, "timeout": 5 }
    ]}],
    "PreToolUse": [{ "matcher": "^(Agent|Task)$", "hooks": [
      { "type": "command", "command": "node \"C:/lab/AI_monitor/hooks/record.mjs\"", "async": true, "timeout": 5 }
    ]}],
    "Notification": [{ "matcher": "", "hooks": [
      { "type": "command", "command": "node \"C:/lab/AI_monitor/hooks/record.mjs\"", "async": true, "timeout": 5 }
    ]}],
    "UserPromptSubmit": [{ "matcher": "", "hooks": [
      { "type": "command", "command": "node \"C:/lab/AI_monitor/hooks/record.mjs\"", "async": true, "timeout": 5 }
    ]}],
    "Stop": [{ "matcher": "", "hooks": [
      { "type": "command", "command": "node \"C:/lab/AI_monitor/hooks/record.mjs\"", "async": true, "timeout": 5 }
    ]}],
    "PostToolUse": [{ "matcher": "", "hooks": [
      { "type": "command", "command": "node \"C:/lab/AI_monitor/hooks/record.mjs\"", "async": true, "timeout": 5 }
    ]}]
  }
}
```

`hooks/record.mjs` whitelists fields per event and never writes prompts, assistant messages, or
transcript paths — only `ts`, `session_id`, `agent_id`/`tool_use_id`, `subagent_type`/`agent_type`,
a truncated `description`, and `cwd`. The hook only fires in sessions whose settings register it —
hence the global install above. This repo's own `.claude/settings.local.json` may also register it;
once installed globally that copy is redundant (Claude Code dedupes identical commands) and can be removed.

The four extra events (`Notification`, `UserPromptSubmit`, `Stop`, `PostToolUse`) go to a separate
file, `.data/session-events.jsonl`, and drive the **waiting** ("waiting for you") state. Whitelist:
only `ts`, `ev`, `session_id`, plus a truncated `notification_type` for Notification — never the
notification message, prompt, `tool_input`, or `transcript_path`. Latest event per session wins:
a permission-type Notification → waiting/permission; `idle_prompt` Notification or `Stop` →
waiting/input; `UserPromptSubmit` / `PostToolUse` clear it. Offline sessions are never marked waiting.

**Important: waiting only works for sessions where the hook is registered.** The hook events are
the only source of the waiting *reason* and of the "Claude replied, your turn" (input) state; a
session in a project without the hook never produces them. (Claude Code's own session-file status
`waiting` is also honoured as a fallback and shown as waiting/permission, but without the hook you
get no "input" state, and no way to tell a stale status from a fresh one.) Run
`npm run hooks:install` once so every project is covered. If the session file goes back to `busy` after a waiting event
(you approved and a long tool is running), the waiting state is cleared without needing any extra hook.

**History stores no content text.** `.data/history.jsonl` only records state transitions
(timestamp, agent id/name/kind/cwd, from/to). It never stores `detail` (which can be the start of a
prompt or a sub-agent description); only transitions into `error` carry a short `error` summary
(≤120 chars). Today's events are cached in memory and the file is read asynchronously.

**`server-start` marker and the heartbeat file.** On every start the server appends a
`{"marker":"server-start","id":"server"}` event. On SIGINT / SIGTERM / SIGHUP (and SIGBREAK on Windows)
it first writes a leave event for every agent. **On Windows, `taskkill /F`, killing the process or
closing the console window usually fires none of these handlers**, so the normal case is "no leave
events". To cover that, the server writes `.data/heartbeat.json` (`{"ts": <epoch ms>}`, temp file +
rename, once a minute) and the next start copies it into the marker as `lastAliveAt`. When computing
the today summary and the frontend timeline, any segment still open at a marker is closed at
`lastAliveAt` (never later than the marker); without a heartbeat file it falls back to the last event
before the marker. So down time is never counted as working time, but real work up to the last
heartbeat (at most ~1 minute stale) is kept. The file holds a single timestamp, no content.
Sub-agents are counted once per id per day even if the server restarts mid-run.

On start, `/events` and `/api/state` hold the first snapshot until every collector has finished its
first scan (5 s cap), and the frontend treats the first snapshot after every (re)connect as a pure
sync: no notifications or chimes for state that merely changed while the server was restarting.

`SubagentStop` means "this turn ended", not "finished": a background sub-agent fires it every
time its turn ends, and being re-woken (e.g. via SendMessage) fires no new `SubagentStart`. So a
Stop only turns the character idle; it leaves after 20 s with no further Stop (each Stop restarts
the countdown). Stops for ids never seen starting (Claude Code's internal helpers) are ignored.

### Waiting queue, re-alert and mini mode

A strip under the header lists every agent that is waiting for you, longest first: colored dot, name,
project, reason (needs approval / needs reply) and a ticking elapsed time. Items waiting 5 minutes or
more turn red. Click one (or press Enter) to open that agent's panel. The strip is hidden when
nobody is waiting.

An agent that stays waiting for 5 minutes triggers one more chime + desktop notification
("... has been waiting for you for 5 minutes"), once per waiting episode (agent id + the time it
entered waiting); a new episode can re-alert again. It follows the same sound / notification toggles
and permission as the other alerts. Episodes already past 5 minutes when the page loads (or after a
reconnect) are *not* re-alerted, so a reload never causes a burst. The threshold is `WAIT_REMIND_MS`
in `web/src/logic/waitQueue.ts`.

**Mini mode**: open `http://127.0.0.1:4321/?mini` (or click "🗗 迷你" in the header, which opens a
360x520 window) for a compact list without the 3D scene: waiting queue on top, then every agent with
status dot, name, project and a short state label, plus connection state and today's estimated cost
vs budget. Alerts keep working in it, so you can leave it in a screen corner. three.js is split into
its own lazily-loaded chunk and is not downloaded in mini mode.

If the main page and the mini window are open in the same browser profile, each alert is *claimed*
per event (key = kind + agent + waiting-since / context level / local date, stored briefly in
`localStorage` as `aim.alertClaim:*`): the first window to claim it plays the chime / shows the
notification, the other stays quiet. Sound and desktop notification are claimed separately, and a window
only claims a channel it can actually deliver (sound on and AudioContext running; notifications on and
permission granted), so a mini window whose audio is still locked leaves the chime to the main page.
Sound / notification toggles sync across windows; the mini header has a 🔊 button, and any click in the
mini window unlocks its audio. If sound is on but a window is still locked, the button becomes
"🔈 click to unlock" and only unlocks/previews that window (it does not mute the others). A claim is marked
done after delivery; if the claimant is closed or throttled, the other window takes over after a few seconds,
and a hidden window only yields when another window is actually visible (published as `aim.win:*`).
Without `localStorage` every window alerts on its own.

## Architecture

```
collectors/*.ts   read each agent's state files (shapes we don't control)
      ↓ normalize into AgentState (shared/types.ts)
store.ts          in-memory state, diffs and pushes only what changed
      ↓
Fastify @127.0.0.1:4321   GET /api/state (first paint), GET /events (SSE)
      ↓
React + Vite      perspective-view room scene
```

Adding a new agent source = one `collectors/*.ts` + one line in `collectors/index.ts`. The
server and frontend stay untouched because they only know `AgentState`.

## Tech stack

| Layer | Choice | Why |
|---|---|---|
| Language | TypeScript (both ends) | The `AgentState` contract is only enforceable if the compiler enforces it |
| Backend | Fastify (Node built-in `http` under it) | SSE + schema, room to grow; only ~3 endpoints |
| Realtime | Server-Sent Events | One-way push; auto-reconnect and plain-text, easier to debug than WebSocket |
| File watching | chokidar | Windows `fs.watch` misses jsonl appends |
| Frontend | React 19 + Vite | Transients entering/leaving is a list-diff problem — React's strength |
| Animation | Motion (framer-motion) | `AnimatePresence` keeps exit animations alive after unmount |
| State | Zustand | Single SSE stream into one store; Context would re-render the whole tree |
| Tests | Vitest | Reuses the Vite pipeline; aliases just work |
| CI | GitHub Actions | Runs typecheck + build + test on every push |

No runtime npm dependencies beyond Fastify + chokidar — the collector layer stays lean on purpose.

## Project structure

```
AI_monitor/
├─ shared/
│  └─ types.ts              AgentState — the contract both ends share
├─ server/                  collector service (Fastify + SSE, binds 127.0.0.1)
│  ├─ index.ts              HTTP: /api/state, /events (SSE), /api/open, static files
│  ├─ store.ts              in-memory state + diff-based push
│  ├─ openCwd.ts            POST /api/open: open an agent's cwd (validated, no shell)
│  └─ collectors/
│     ├─ index.ts           registry — the only file touched to add a source
│     ├─ isAlive.ts         shared pid-liveness check (defeats zombie state)
│     ├─ claudeSessions.ts  Claude Code sessions (+ tasks)
│     ├─ claudeTasks.ts     per-session task files + progress
│     ├─ claudeJobs.ts      Claude Code background jobs + timeline
│     ├─ claudeSubagents.ts Claude Code in-session sub-agents (hook event log)
│     ├─ codexJobs.ts       Codex plugin jobs
│     └─ codexCli.ts        native codex CLI (~/.codex/)
├─ web/                     frontend (Vite root)
│  ├─ index.html
│  └─ src/
│     ├─ main.tsx           entry
│     ├─ App.tsx            room scene: stage, stations, walkers, panel
│     ├─ Station.tsx        a resident's desk + status
│     ├─ Walker.tsx         one CSS-drawn chibi character
│     ├─ TaskPanel.tsx      click-to-open task detail
│     ├─ agentStyle.ts      id-prefix → color / label / phrases
│     ├─ useAgentStream.ts  EventSource → Zustand store
│     └─ styles.css         tokens, themes, perspective floor
├─ tests/                   Vitest unit tests (one per collector)
├─ config.json             agent names / colors / fallback phrases
├─ vite.config.ts          frontend build + dev proxy
├─ vitest.config.ts        test runner (root differs from the app)
├─ tsconfig.json
└─ .github/workflows/ci.yml   typecheck + build + test on push
```

## Development

```bash
npm install
npm run dev:server   # collector service, 127.0.0.1:4321
npm run dev:web      # Vite dev server, 5173 (proxies /api and /events)
```

Open http://localhost:5173 . "Connected" in the top-right means SSE is live; an empty office
when no agents are running is expected — it is not a connection failure.

```bash
npm run typecheck    # tsc --noEmit
npm test             # Vitest unit tests (collectors)
```

## Production

```bash
npm run build        # emits server/public/
npm start            # server only, open http://127.0.0.1:4321
```

If port 4321 is taken, set `AIM_PORT` (1024–65535; invalid values abort startup): `AIM_PORT=4322 npm start`.
The `/api/open` Host/Origin allowlist and the `npm run dev` proxy follow it.

## Security

- The server binds to `127.0.0.1` only — this page surfaces your work across every project, so
  it is never exposed externally.
- Collectors emit a field whitelist. The `text` field in `timeline.jsonl` holds full
  conversation transcripts and never reaches the frontend.

### `POST /api/open` — open an agent's working directory

Clicking a character can open that agent's `cwd` in the file manager or VS Code. Because this lets
a browser trigger local program execution, the endpoint is deliberately narrow
(implementation: `server/openCwd.ts`):

- Body is `{ "id": string, "target": "folder" | "editor" }` (JSON schema, `id` ≤ 200 chars, no
  extra fields). **The path never comes from the client** — the server looks up the agent's `cwd`
  in its own store. Unknown id / no cwd → 404.
- The cwd must be a local absolute path (drive-letter path on Windows). UNC (`\\server\share`)
  and device paths (`\\?\`, `\\.\`) are rejected *before* touching the filesystem (resolving a
  UNC path would make Windows open an SMB connection). After `realpath` it must still be local and
  must be a directory — never a file, which explorer/open would execute.
- Programs are started with `spawn` + argument array, `shell: false`, `detached` + `unref`, using
  absolute executables: `%SystemRoot%\explorer.exe` on Windows, `/usr/bin/open` on macOS,
  `xdg-open` on Linux. For the editor, Windows resolves `Code.exe` directly (never `code.cmd`, which
  would require `cmd.exe`) and returns 501 if VS Code isn't found; elsewhere `code` is executed
  without a shell. Editor paths go after `--`. `ELECTRON_RUN_AS_NODE` / `NODE_OPTIONS` are stripped
  from the child environment.
- CSRF / DNS rebinding: requires header `X-AI-Monitor: 1` (forces a CORS preflight, and the
  server sends no CORS headers), `Content-Type: application/json`, a `Host` of
  `127.0.0.1|localhost|[::1]:4321`, and — if present — an `Origin` on loopback with port 4321 (the server) or 5173 (the Vite dev server) only. The Vite
  dev proxy rewrites `Host` to `127.0.0.1:4321` but leaves `Origin` untouched.
- One request per agent id per second (429 otherwise). Errors are `{ "error": string }` with no
  system details.

## Configuration

`config.json` sets each agent's display name, colors, and fallback bubble phrases. Bubbles
prefer the agent's real current task and fall back to these phrases only when none is available.

### Daily budget

```json
"budget": { "dailyUsd": 20 }
```

Optional. When `budget.dailyUsd` is a positive number, the usage whiteboard shows `$cost / $20`,
turns orange at 80% and red at 100%, and a desktop notification (plus chime) fires once per day when
the budget is crossed (chime follows the sound toggle, desktop notification follows the notify toggle).
On a later day it fires again only if the cost differs from the last alert, so a carried-over
figure with no new spending stays quiet (the figure can also drop as sessions leave, so a lower
value still counts as new). Missing or invalid values turn the feature off.

Today's figure comes from a small daily usage ledger (`.data/usage-daily.json`, ids/numbers/dates only,
60-day retention): each time a session's cumulative usage is observed, the increase since the previous
observation is added to that local day. Known limitation: the ledger only counts usage seen *after* the
monitor first observes a session (a session already running when the monitor starts is counted from that
point, never from zero), and a cumulative value that drops (session restart) is treated as a new baseline.
So it can under-count but never over-counts; treat it as an estimate, not an exact bill. The summary
endpoint always sends this ledger figure (never the old cumulative sum, which inflates), so on a fresh
install the figure starts at $0 and grows as new usage is observed.

Timeline drawer: tabs for Today / last 7 days / last 30 days (`GET /api/summary/days?days=1..30`: per
day working and waiting hours, sub-agent count and cost) and "copy Markdown" / "download .md" buttons for
a daily report. Multi-day history is read from `history.jsonl` plus its `.1` backup, so how far back it
goes is limited by the 5 MB rotation.

Agents whose context window passes 80% / 95% get a warning bubble and a one-time notification.

### LINE push when an agent waits too long (optional)

When an agent has been in `waiting` (needs your permission approval or your reply) continuously for
`waitingMinutes`, the server pushes one LINE message to your phone — handy when you're away from the
desk. Off unless both env vars below are set (startup prints one line saying whether it's on; the
credentials themselves are never printed). Implementation: `server/linePush.ts`.

1. In the [LINE Developers console](https://developers.line.biz/console/), create a provider and a
   **Messaging API** channel, then add the channel's bot as a friend from your phone (QR code on the
   *Messaging API* tab).
2. *Messaging API* tab → issue a **Channel access token (long-lived)**.
3. *Basic settings* tab → copy **Your user ID** (`U` + 32 hex chars) — that's the push target.
4. Set user-level environment variables (not in `config.json`, not in any committed file), then
   restart the server from a new terminal:

```powershell
# current session only
$env:AIM_LINE_CHANNEL_TOKEN = "..."
$env:AIM_LINE_TO = "Uxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
# or persist for your Windows user (still not in the repo)
[Environment]::SetEnvironmentVariable("AIM_LINE_CHANNEL_TOKEN", "...", "User")
[Environment]::SetEnvironmentVariable("AIM_LINE_TO", "Uxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "User")
```

The monitor strips every `AIM_LINE_*` variable (case-insensitive) from the environment of processes it
launches (Explorer / VS Code via the open-folder buttons), so their terminals, extensions and agents
don't inherit the token — but a user-level variable is still visible to any process you start yourself.

Settings (`config.json`, all optional; invalid values fall back to the defaults):

```json
"linePush": { "waitingMinutes": 10, "includeProject": false, "maxPerHour": 6 }
```

- `waitingMinutes` (integer 1–1440, default 10): continuous waiting time before a push. One push per
  waiting episode; leaving `waiting` and coming back starts a new episode. After a server restart the
  clock starts from when the server first sees the agent, so a restart doesn't cause a burst.
- `includeProject` (boolean, default false): append the working directory's **folder name** (not the path).
- `maxPerHour` (integer 1–60, default 6): global rolling-hour cap on messages. Agents crossing the
  threshold in the same check (or while capped) are merged into one message.
- `quotaReserve` (integer 0–1000, default 10): when this month's remaining LINE message quota drops to
  this number or below, only the over-budget notice is sent; at 0 remaining, all pushes pause until the
  quota resets. The header shows a `💬 LINE 剩 N` badge (hover for details).

**What leaves the machine** — one HTTPS POST to the hard-coded `https://api.line.me/v2/bot/message/push`
with your token (as `Authorization: Bearer`), your user ID, and a text containing only: each agent's
display name (e.g. `Claude Code`), the reason (`等你核准權限` / `等你回覆`), minutes waited, and — only if
`includeProject` is true — the folder name. Never prompts, messages, `detail`, error text, tasks, or
full paths. A 401/403 disables pushes until the next restart; 429/5xx/timeouts are dropped, not retried.
Every 15 minutes it also GETs the hard-coded `…/v2/bot/message/quota` and `…/quota/consumption`
(same token) to read the monthly quota; only the numeric `type` / `value` / `totalUsage` fields are used.
