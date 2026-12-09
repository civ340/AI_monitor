# AI Agent 辦公室

> English: [README.md](./README.md)

把「監控我的 AI coding agent」變成一個可愛的辦公室場景：每個 agent 是一隻在房間裡走動的
角色，頭上冒出目前在做什麼的對話泡泡，點下去看它手上的任務。資料全部來自本機各 agent
自己寫的狀態檔，即時更新。

## 監控對象

| 工位 | 資料來源 |
|---|---|
| Claude Code（每個 session 一個） | `~/.claude/sessions/`、`~/.claude/tasks/` |
| Claude Code 背景 job | `~/.claude/jobs/` |
| Claude Code session 內 subagent（Task/Agent tool） | `.data/subagents.jsonl`（透過 Claude Code hooks，見下方） |
| Codex（Claude Code 的 codex plugin） | `~/.claude/plugins/data/codex-openai-codex/state/` |
| Codex CLI（直接下 `codex` 指令跑的） | `~/.codex/sessions/` |

常駐 agent（Claude Code、Codex）站在自己的工位；臨時的背景 job 與 session 內 subagent
會走進房間、做完離場。

### 監控範圍：背景 job 與 session 內 subagent

上面每個來源最終都會變成監控讀得到的狀態檔或事件記錄：

- ✅ 會顯示：Claude Code session、`~/.claude/jobs/` 的 daemon job、`/codex:rescue --background`
  等 codex plugin job、原生 `codex` CLI 執行，以及 —— 因為 subagent 本身不會寫狀態檔 ——
  透過 Claude Code hook 補抓到的 Task/Agent tool subagent（scout / executor / verifier 等）。

#### session 內 subagent：怎麼抓到的

subagent 跑在 parent Claude Code 行程**內部**，不會自己寫狀態檔，所以任何 collector 都無法
直接從磁碟讀到它。改用 Claude Code hook（`hooks/record.mjs`）在三個 hook 事件（另有四個
session 層級事件，見下方）觸發時把一筆精簡事件 append 進 `.data/subagents.jsonl`，
`server/collectors/claudeSubagents.ts` 再增量讀取這份記錄。

**建議全域安裝 hook**，任何專案的 Claude Code session 都會觸發：

```bash
npm run hooks:install                          # 註冊到 ~/.claude/settings.json
node hooks/install.mjs install --dry-run       # 只預覽各事件會怎麼變，不寫檔
npm run hooks:uninstall                        # 只移除本工具的 hook 項目
```

安裝程式只動 command 正好是 `node "<這個 repo>/hooks/record.mjs"`（*這份* checkout 的絕對路徑）的項目：
在每個事件陣列尾端追加自己的 matcher-group，其他 hook、其他 key 與 key 順序完全不動（你原本掛在
同事件上的 hook 照常執行）；別的工具的 `…/hooks/record.mjs` 一律不改也不刪。重複執行不會重複新增。
**repo 要搬家時**，請先在舊位置執行 `npm run hooks:uninstall`（或手動刪掉舊項目）：指向舊路徑的
項目會被當成別人的而原封不動，安裝程式只會印出提醒。殘留的舊項目大致無害——檔案不存在時 `node`
只會以非 0 結束，而且這個 hook 是 async。每次寫入前都會先把原檔複製成同目錄的
`settings.json.aim-backup-YYYYMMDD-HHmmss`，再用暫存檔 + rename 原子替換。檔案不是合法 JSON、
或 `hooks` 不是物件時會直接中止、什麼都不寫。uninstall 只移除這些項目（以及因此變空的
group / 事件 / `hooks` 物件）。要指定別的設定檔可用 `--settings <path>` 或環境變數 `AIM_SETTINGS_PATH`。

手動註冊的寫法如下供參考（與安裝程式寫入的內容相同；只想監看特定專案時，也可以放進該專案的
`.claude/settings.local.json`）：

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

`hooks/record.mjs`依事件做欄位白名單，絕不寫入 prompt、assistant 回覆內容或 transcript
路徑 —— 只留 `ts`、`session_id`、`agent_id`/`tool_use_id`、`subagent_type`/`agent_type`、
截斷過的 `description`、以及 `cwd`。hook 只會在有註冊它的 session 裡觸發 —— 所以才建議上面的
全域安裝。這個 repo 自己的 `.claude/settings.local.json` 可能也註冊了一份；全域裝好後那份就多餘了
（指令字串相同時 Claude Code 會去重），可以移除。

另外四個事件（`Notification`、`UserPromptSubmit`、`Stop`、`PostToolUse`）寫到另一個檔
`.data/session-events.jsonl`，用來判斷「**等你回覆**」（waiting）狀態。白名單只有 `ts`、`ev`、
`session_id`，Notification 另存截斷過的 `notification_type` —— 絕不寫入通知訊息文字、prompt、
`tool_input`、`transcript_path`。每個 session 以最新一筆事件為準：權限類 Notification →
waiting/permission；`idle_prompt` Notification 或 `Stop` → waiting/input；`UserPromptSubmit` /
`PostToolUse` 則清除。已經 offline 的 session 不會標 waiting。

**重要：waiting 只對有註冊 hook 的 session 有效。** waiting 的「原因」與「Claude 回完話、換你了」
（input）都只來自 hook 事件；沒註冊 hook 的專案不會有這些訊號。（Claude Code 自己寫在 session 檔的
`waiting` status 也會被採用當後備、顯示成 waiting/permission，但沒有 hook 就沒有 input 狀態，也分不出
過期與否。）執行一次 `npm run hooks:install` 就能涵蓋所有專案。若 waiting 事件之後 session 檔的 status 變回 `busy`
（你已核准、長工具執行中），waiting 會自動清除，不需要額外的 hook。

**歷史檔不存內容文字。** `.data/history.jsonl` 只記狀態轉換（時間、agent id／名稱／類型／cwd、from／to），
絕不存 `detail`（可能是 prompt 開頭或 subagent 描述）；只有轉成 `error` 的事件會帶一行 `error` 摘要
（≤120 字）。今天的事件在記憶體快取，檔案用非同步讀取。

**`server-start` 標記與心跳檔。** 每次啟動 server 會寫一筆 `{"marker":"server-start","id":"server"}` 事件；
收到 SIGINT / SIGTERM / SIGHUP（Windows 另有 SIGBREAK）時會先替每個 agent 寫離場事件。
**Windows 上 `taskkill /F`、直接結束行程或關掉主控台視窗通常不會觸發任何 handler**，所以常態是「沒有離場事件」。
為此 server 每分鐘把存活時間寫進 `.data/heartbeat.json`（`{"ts": <epoch ms>}`，先寫暫存檔再 rename），
下次啟動時讀出來放進標記的 `lastAliveAt`。今日摘要與前端時間軸遇到標記時，會把仍開著的段落結束在
`lastAliveAt`（不會晚於標記本身）；沒有心跳檔就退回標記前最後一筆事件。這樣停機時間不會被算成工作時間，
而最後一次心跳（至多約 1 分鐘誤差）以前的真實工作時間也不會被抹掉。檔案只有一個時間戳，沒有任何內容文字。
臨時人力（subagent）每個 id 每天只計一次，server 中途重啟也不會重複計數。

啟動時 `/events` 與 `/api/state` 會等所有 collector 首輪掃描完成（上限 5 秒，逾時一次後就不再等）才送出第一份 snapshot；
前端對「每次（重）連線後的第一份 snapshot」只同步狀態、不發通知與提示音，所以 server 重啟不會重發
permission 通知。

`SubagentStop` 代表「這一輪做完」而不是「結束」：背景 subagent 每輪結束都會發一次，被
SendMessage 等方式重新喚醒時也不會再發 `SubagentStart`。所以收到 Stop 只把角色轉成 idle，
20 秒內沒有新的 Stop 才離場（每次 Stop 重新起算）。沒看過 start 的 id 的 Stop（Claude Code
內部的輔助 agent）一律忽略。

### 等你處理佇列、再提醒與迷你模式

標題列下方有一條「等你處理」，列出所有正在等你的 agent，等最久的排最前面：顏色點、名稱、專案、
原因（等你核准／等你回覆）與會自己前進的等待時間。等待滿 5 分鐘的項目會變紅強調。點一下（或用
Tab + Enter）就會開啟該 agent 的面板。沒人在等時整條隱藏。

agent 持續等待滿 5 分鐘時，會再響一次提示音並跳一次桌面通知（「… 已經等你 5 分鐘了」），
每個等待回合（agent id + 進入 waiting 的時間）只提醒一次；離開後重新進入 waiting 算新回合，可再提醒。
遵循與其他提醒相同的提示音／通知開關與權限。頁面載入（或斷線重連）當下就已經超過 5 分鐘的回合
**不會**補提醒，所以重新整理不會一次連響。門檻是 `web/src/logic/waitQueue.ts` 的 `WAIT_REMIND_MS`。

**迷你模式**：開 `http://127.0.0.1:4321/?mini`（或按標題列的「🗗 迷你」，會開一個 360x520 的小視窗）
就是沒有 3D 場景的精簡清單：最上面是等你處理佇列，下面每位 agent 一列（狀態點、名稱、專案、簡短狀態），
另有連線狀態與今日估算花費／預算。提醒在迷你模式照常運作，可以放在螢幕角落常駐。three.js 已拆成
獨立、延遲載入的 chunk，迷你模式不會下載它。

主頁與迷你視窗開在同一個瀏覽器設定檔時，每則提示會先「認領」（key＝種類 + agent + 進入等待時間／context 等級／本地日期，
暫存在 `localStorage` 的 `aim.alertClaim:*`）：先認領到的視窗出聲／跳通知，另一個不重複。聲音與桌面通知分開認領，
且視窗只認領自己真的送得出去的管道（提示音開且 AudioContext 能出聲；通知開且權限已授權），所以迷你視窗的聲音還沒
解鎖時，提示音會由主頁出。聲音／通知開關會跨視窗同步；迷你模式標題列有 🔊 按鈕，在迷你視窗點任何地方也會解鎖聲音。
聲音開著但這個視窗還鎖著時，按鈕會變成「🔈 點我解鎖」，只解鎖並試聽，不會把所有視窗靜音。
送出後認領會標記完成；認領者中途被關掉或被節流時，另一個視窗會在幾秒後接手，不會漏掉；只有在另一個視窗
正看得到時，背景視窗才會多等一下讓位（視窗可見性登記在 `aim.win:*`）。
沒有 `localStorage` 時每個視窗各自提示。

## 架構

```
collectors/*.ts   讀各 agent 的狀態檔（格式不歸我們控制）
      ↓ normalize 成 AgentState（shared/types.ts）
store.ts          記憶體狀態，diff 後只推有變的
      ↓
Fastify @127.0.0.1:4321   GET /api/state（首屏）、GET /events（SSE）
      ↓
React + Vite      透視視角的房間場景
```

加一個新的 agent 來源＝寫一個 `collectors/*.ts` + 在 `collectors/index.ts` 註冊一行，
server 與前端都不用動，因為它們只認識 `AgentState`。

## 使用技術

| 層 | 選擇 | 理由 |
|---|---|---|
| 語言 | TypeScript（前後端） | `AgentState` 契約只有編譯器強制才守得住 |
| 後端 | Fastify（底層是 Node 內建 `http`） | SSE + schema，有成長空間；就約 3 個端點 |
| 即時 | Server-Sent Events | 單向推播；內建自動重連、純文字好除錯，比 WebSocket 適合 |
| 檔案監看 | chokidar | Windows `fs.watch` 會漏掉 jsonl 的 append |
| 前端 | React 19 + Vite | 臨時角色進出是 list-diff 問題，正是 React 的強項 |
| 動畫 | Motion（framer-motion） | `AnimatePresence` 讓退場動畫在 unmount 後還能播完 |
| 狀態 | Zustand | 單一 SSE 串流灌進一個 store；用 Context 會整棵重繪 |
| 測試 | Vitest | 複用 Vite 管線，路徑別名直接可用 |
| CI | GitHub Actions | 每次 push 自動跑 typecheck + build + test |

除了 Fastify + chokidar，執行期沒有其他 npm 依賴 —— collector 這層刻意保持精簡。

## 專案結構

```
AI_monitor/
├─ shared/
│  └─ types.ts              AgentState — 前後端共用的契約
├─ server/                  collector 服務（Fastify + SSE，綁 127.0.0.1）
│  ├─ index.ts              HTTP：/api/state、/events (SSE)、/api/open、靜態檔
│  ├─ store.ts              記憶體狀態 + diff 推播
│  ├─ openCwd.ts            POST /api/open：開啟 agent 的 cwd（驗證過、不經 shell）
│  └─ collectors/
│     ├─ index.ts           註冊表 — 加來源時唯一要動的檔
│     ├─ isAlive.ts         共用的 pid 存活檢查（戳破殭屍狀態）
│     ├─ claudeSessions.ts  Claude Code session（+ 任務）
│     ├─ claudeTasks.ts     每個 session 的任務檔 + 進度
│     ├─ claudeJobs.ts      Claude Code 背景 job + timeline
│     ├─ claudeSubagents.ts Claude Code session 內 subagent（hook 事件記錄）
│     ├─ codexJobs.ts       Codex plugin 的 job
│     └─ codexCli.ts        原生 codex CLI（~/.codex/）
├─ web/                     前端（Vite root）
│  ├─ index.html
│  └─ src/
│     ├─ main.tsx           進入點
│     ├─ App.tsx            房間場景：舞台、工位、角色、面板
│     ├─ Station.tsx        常駐的桌子 + 狀態
│     ├─ Walker.tsx         一隻純 CSS 畫的 chibi 角色
│     ├─ TaskPanel.tsx      點擊開啟的任務詳情
│     ├─ agentStyle.ts      id 前綴 → 顏色 / 名稱 / 台詞
│     ├─ useAgentStream.ts  EventSource → Zustand store
│     └─ styles.css         token、主題、透視地板
├─ tests/                   Vitest 單元測試（每個 collector 一份）
├─ config.json             agent 名稱 / 配色 / fallback 台詞
├─ vite.config.ts          前端 build + dev proxy
├─ vitest.config.ts        測試（root 與 app 不同）
├─ tsconfig.json
└─ .github/workflows/ci.yml   push 時跑 typecheck + build + test
```

## 開發

```bash
npm install
npm run dev:server   # collector 服務，127.0.0.1:4321
npm run dev:web      # Vite dev server，5173（proxy 轉 /api、/events）
```

開 http://localhost:5173 。右上角顯示「已連線」代表 SSE 通了；沒有 agent 時是空辦公室，
不是連線失敗。

```bash
npm run typecheck    # tsc --noEmit
npm test             # Vitest 單元測試（collector）
```

## 上線

```bash
npm run build        # 產出 server/public/
npm start            # 只跑 server，開 http://127.0.0.1:4321
```

4321 被別的程式占用時，用環境變數 `AIM_PORT` 換 port（1024–65535，不合法會直接報錯）：
`AIM_PORT=4322 npm start`。`/api/open` 的 Host／Origin 白名單與 `npm run dev` 的 proxy 都會跟著換。

## 安全

- 服務只綁 `127.0.0.1` —— 這頁會顯示你所有專案的工作內容，絕不對外。
- collector 走欄位白名單。`timeline.jsonl` 的 `text` 欄位是完整對話全文，永遠不會送到前端。

### `POST /api/open` —— 開啟 agent 的工作目錄

點角色可以用檔案總管或 VS Code 開啟該 agent 的 `cwd`。這等於讓瀏覽器觸發本機程式執行，
所以端點刻意收得很窄（實作：`server/openCwd.ts`）：

- body 為 `{ "id": string, "target": "folder" | "editor" }`（JSON schema 驗證，`id` ≤ 200 字、
  不允許多餘欄位）。**路徑絕不來自 client** —— server 用 id 從自己的 store 查 `cwd`；
  查不到或沒有 cwd → 404。
- cwd 必須是本機絕對路徑（Windows 要有磁碟機代號）。UNC（`\\server\share`）與裝置路徑
  （`\\?\`、`\\.\`）在碰檔案系統**之前**就拒絕（對 UNC 做 realpath 會讓 Windows 發起 SMB 連線）。
  `realpath` 後仍須是本機路徑，且必須是資料夾 —— 檔案會被 explorer／open 直接執行，一律不收。
- 用 `spawn` + 陣列參數、`shell: false`、`detached` + `unref` 啟動，執行檔用絕對路徑：
  Windows `%SystemRoot%\explorer.exe`、macOS `/usr/bin/open`、Linux `xdg-open`。editor 在 Windows
  直接找 `Code.exe`（不用需要 `cmd.exe` 的 `code.cmd`），找不到回 501；其他平台以不經 shell 的方式
  執行 `code`。editor 的路徑放在 `--` 之後；子程序環境會移除 `ELECTRON_RUN_AS_NODE`／`NODE_OPTIONS`。
- CSRF／DNS rebinding：必須帶 `X-AI-Monitor: 1`（強制 CORS preflight，而 server 不回任何 CORS
  header）、`Content-Type: application/json`、`Host` 為 `127.0.0.1|localhost|[::1]:4321`，有 `Origin`
  時必須是 loopback 且 port 只能是 4321（本服務）或 5173（Vite dev server）。Vite dev proxy 會把 `Host` 改寫成 `127.0.0.1:4321`，但不動 `Origin`。
- 同一個 agent id 每秒只處理一次（否則 429）。錯誤一律 `{ "error": string }`，不帶系統細節。

## 設定

`config.json` 調各 agent 的顯示名、配色與 fallback 對話台詞。泡泡優先顯示 agent 真實的
當前工作，沒有時才用這裡的台詞墊檔。

### 每日預算

```json
"budget": { "dailyUsd": 20 }
```

選填。`budget.dailyUsd` 為正數時，用量白板會顯示「$成本 / $20」，達 80% 轉橘、100% 轉紅，
並在首次超標時發桌面通知與提示音（一天最多一次；提示音看聲音開關，桌面通知看通知開關）。隔天只要成本跟上次通知時不同就會再發，
沿用前一天的累計值但沒有新花費則不會重複（session 離開時數字也會變小，所以變低也算有變）。缺漏或不合法則關閉此功能。

「今日」用量來自每日用量帳本（`.data/usage-daily.json`，只存 id、數字、日期，保留 60 天）：
每次觀察到 session 的累計用量，就把和上次觀察的差額記在當天（本地日期）。已知限制：帳本只計入 monitor
「第一次看到該 session 之後」的增量（monitor 啟動時已在跑的 session 從那一刻起算，不會從 0 算起），
累計值變小（session 重啟）則視為新基準。所以只會少算、不會多算，屬於估算值而非精確帳單。
摘要 API 一律回傳帳本的數字（不再退回會膨脹的舊算法：store 內各 session 累計用量加總），
所以全新安裝時今日用量從 $0 起算，隨新觀察到的用量增加。

時間軸抽屜：可切換「今日／近 7 天／近 30 天」（`GET /api/summary/days?days=1..30`：每天的工作與等待
時數、subagent 數量與成本），並有「複製 Markdown」「下載 .md」按鈕產出日報。多日歷史讀自
`history.jsonl` 與其 `.1` 備份，能回溯多久受 5 MB 輪替限制。

agent 的 context 視窗用量超過 80%／95% 時，會顯示警告泡泡並通知一次。

### agent 等太久時推播 LINE（選用）

agent 持續處於 `waiting`（等你核准權限或等你回覆）達 `waitingMinutes` 分鐘時，server 會推一則 LINE
訊息到你的手機 —— 離開座位也看得到。下面兩個環境變數都設了才會啟用（啟動時印一行說明是否啟用，
不會印出憑證本身）。實作：`server/linePush.ts`。

1. 到 [LINE Developers console](https://developers.line.biz/console/) 建 provider 與 **Messaging API**
   channel，再用手機加這個 channel 的 bot 為好友（QR code 在 *Messaging API* 分頁）。
2. *Messaging API* 分頁 → 發行 **Channel access token (long-lived)**。
3. *Basic settings* 分頁 → 複製 **Your user ID**（`U` 加 32 個十六進位字元），這就是推播對象。
4. 設成使用者層級的環境變數（不要放 `config.json`，也不要放任何會 commit 的檔案），再從新的終端機重啟 server：

```powershell
# 只在目前這個視窗有效
$env:AIM_LINE_CHANNEL_TOKEN = "..."
$env:AIM_LINE_TO = "Uxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
# 或存成 Windows 使用者環境變數（一樣不進 repo）
[Environment]::SetEnvironmentVariable("AIM_LINE_CHANNEL_TOKEN", "...", "User")
[Environment]::SetEnvironmentVariable("AIM_LINE_TO", "Uxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "User")
```

monitor 啟動的程序（開資料夾按鈕叫起的 Explorer／VS Code）會拿掉所有 `AIM_LINE_*` 變數（不分大小寫），
所以它們的終端機、擴充套件與 agent 不會繼承 token；但使用者層級的環境變數，你自己開的任何程序仍看得到。

設定（`config.json`，全部選填；不合法的值退回預設）：

```json
"linePush": { "waitingMinutes": 10, "includeProject": false, "maxPerHour": 6 }
```

- `waitingMinutes`（整數 1–1440，預設 10）：連續等待多久才推。每段 waiting 只推一次；離開 `waiting`
  再回來算新的一段。server 重啟後從 server 第一次看到該 agent 起算，所以重啟不會一次狂推。
- `includeProject`（布林，預設 false）：附上工作目錄的**資料夾名**（不是完整路徑）。
- `maxPerHour`（整數 1–60，預設 6）：全域滾動一小時的訊息上限。同一次檢查（或被上限擋住期間）
  跨過門檻的多個 agent 會合併成一則。
- `quotaReserve`（整數 0–1000，預設 10）：本月 LINE 額度剩這麼多（含）以下時，只送「超過預算」那則；
  剩 0 則就全部暫停，等額度恢復。標題列會顯示 `💬 LINE 剩 N`（滑上去看明細）。

**會離開本機的資料** —— 對寫死的 `https://api.line.me/v2/bot/message/push` 發一次 HTTPS POST，
內容只有你的 token（`Authorization: Bearer`）、你的 user ID，以及一段文字：各 agent 的顯示名
（如 `Claude Code`）、原因（`等你核准權限`／`等你回覆`）、等了幾分鐘，`includeProject` 為 true 時才加資料夾名。
絕不含 prompt、對話、`detail`、錯誤訊息、tasks 或完整路徑。收到 401/403 會停用到下次重啟；
429/5xx/逾時直接丟掉、不重試。
另外每 15 分鐘用同一個 token GET 寫死的 `…/v2/bot/message/quota` 與 `…/quota/consumption` 查本月額度，
只取 `type`／`value`／`totalUsage` 這幾個數字欄位。
