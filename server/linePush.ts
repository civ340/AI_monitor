import { readFileSync } from "node:fs";
import type { AgentState, WaitingReason } from "@shared/types.js";

/**
 * agent 等使用者太久 → 推一則 LINE 訊息到手機（離開座位時也看得到）。
 *
 * 安全設計（改這個檔之前先讀）：
 * - 憑證只從環境變數讀：AIM_LINE_CHANNEL_TOKEN（Messaging API channel access token）、
 *   AIM_LINE_TO（推播對象 userId）。任一缺漏或格式不對 → 功能關閉。絕不放 config.json、程式碼。
 * - token 絕不出現在 log、例外訊息、回傳值裡：失敗時只記 HTTP status 或錯誤的 name，
 *   不記 fetch 的錯誤訊息／cause（可能夾帶 request 內容），也不讀回應 body。
 * - URL 寫死，不可由設定改（沒有 SSRF／外洩通道）；redirect: "error"，不讓 Authorization 跟著轉址走。
 * - 送出的內容是白名單：agent 顯示名、等待原因（中文）、等了幾分鐘；includeProject 開啟時才加
 *   工作目錄的「資料夾名」（basename，不是完整路徑）。絕不送 detail、error、tasks、完整 cwd。
 * - 401/403 → 本次執行期間停用；429/5xx/逾時/網路錯誤 → 直接丟掉，不重試。任何錯誤都不往外丟。
 */

const PUSH_URL = "https://api.line.me/v2/bot/message/push";
const ENV_TOKEN = "AIM_LINE_CHANNEL_TOKEN";
const ENV_TO = "AIM_LINE_TO";
const REQUEST_TIMEOUT_MS = 10_000;
export const CHECK_INTERVAL_MS = 30_000;
const HOUR_MS = 60 * 60_000;
/** LINE text 上限是 5000 字；手機通知看得到的遠比這少，取個保守值 */
export const MAX_TEXT_LENGTH = 1000;
/** 一則訊息最多列幾個 agent，其餘合併成「還有 N 個」 */
const MAX_LINES = 10;
const MAX_NAME_LENGTH = 40;
const LOG_PREFIX = "[line-push]";

export type LinePushSettings = {
  /** 連續 waiting 幾分鐘才推播 */
  waitingMinutes: number;
  /** 訊息是否附上工作目錄的資料夾名（basename） */
  includeProject: boolean;
  /** 全域每小時（滾動視窗）最多送幾則 */
  maxPerHour: number;
};

export const DEFAULT_SETTINGS: Readonly<LinePushSettings> = Object.freeze({
  waitingMinutes: 10,
  includeProject: false,
  maxPerHour: 6,
});

function intInRange(v: unknown, min: number, max: number): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined;
}

/** config.json 的 linePush 區塊。每個欄位獨立驗證，不合法就用預設值 */
export function parseSettings(raw: unknown): LinePushSettings {
  const o = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    waitingMinutes: intInRange(o.waitingMinutes, 1, 24 * 60) ?? DEFAULT_SETTINGS.waitingMinutes,
    includeProject: typeof o.includeProject === "boolean" ? o.includeProject : DEFAULT_SETTINGS.includeProject,
    maxPerHour: intInRange(o.maxPerHour, 1, 60) ?? DEFAULT_SETTINGS.maxPerHour,
  };
}

/** 讀 config.json 的 linePush；檔案不存在或壞掉都退回預設值，不讓推播設定擋住服務啟動 */
export function loadSettings(file: URL | string = new URL("../config.json", import.meta.url)): LinePushSettings {
  try {
    const cfg: unknown = JSON.parse(readFileSync(file, "utf8"));
    const section = cfg !== null && typeof cfg === "object" ? (cfg as Record<string, unknown>).linePush : undefined;
    return parseSettings(section);
  } catch {
    return parseSettings(undefined);
  }
}

export type LineCredentials = { token: string; to: string };

/**
 * 從環境變數取憑證。缺漏或格式不對回傳原因（不含任何憑證內容）。
 * token 只收可見 ASCII（避免 header injection）；to 必須是 LINE 的 user／group／room id 格式。
 */
export function readCredentials(
  env: Readonly<Record<string, string | undefined>>,
): { ok: true; creds: LineCredentials } | { ok: false; reason: string } {
  const token = env[ENV_TOKEN]?.trim() ?? "";
  const to = env[ENV_TO]?.trim() ?? "";
  if (!token || !to) return { ok: false, reason: `未設定 ${ENV_TOKEN} / ${ENV_TO}` };
  if (token.length > 4096 || !/^[\x21-\x7e]+$/.test(token)) return { ok: false, reason: `${ENV_TOKEN} 格式不正確` };
  if (!/^[UCR][0-9a-f]{32}$/.test(to)) return { ok: false, reason: `${ENV_TO} 格式不正確（應為 U 開頭加 32 個十六進位字元）` };
  return { ok: true, creds: { token, to } };
}

/** 一段 waiting：同一個 agent、同一個 stateSince 就是同一段 */
export type DueEpisode = {
  key: string;
  name: string;
  reason?: WaitingReason;
  since: number;
  cwd?: string;
};

export function episodeKey(a: Pick<AgentState, "id" | "stateSince">): string {
  return `${a.id}\u0000${a.stateSince}`;
}

/**
 * 純函式：哪些 waiting 段落現在該推。
 * 條件：state === "waiting"、stateSince 有值、已連續等 ≥ waitingMinutes、這一段還沒推過。
 * offline／其他狀態一律不推。
 */
export function selectDue(
  agents: readonly AgentState[],
  now: number,
  settings: Pick<LinePushSettings, "waitingMinutes">,
  handled: ReadonlySet<string>,
): DueEpisode[] {
  const threshold = settings.waitingMinutes * 60_000;
  const out: DueEpisode[] = [];
  for (const a of agents) {
    if (a.state !== "waiting") continue;
    const since = a.stateSince;
    if (typeof since !== "number" || !Number.isFinite(since)) continue;
    if (now - since < threshold) continue;
    const key = episodeKey(a);
    if (handled.has(key)) continue;
    out.push({ key, name: a.name, reason: a.waitingReason, since, cwd: a.cwd });
  }
  return out;
}

/** 去掉控制字元（含換行，避免一個 agent 名稱偽造多行訊息）並截斷 */
function clean(s: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** 只取最後一段資料夾名，Windows 與 POSIX 分隔符都吃 */
export function projectName(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  const last = parts[parts.length - 1];
  if (!last || /^[A-Za-z]:$/.test(last)) return undefined;
  const name = clean(last, MAX_NAME_LENGTH);
  return name || undefined;
}

function reasonText(r: WaitingReason | undefined): string {
  if (r === "permission") return "等你核准權限";
  if (r === "input") return "等你回覆";
  return "在等你";
}

/** 白名單組訊息：顯示名、原因、等了幾分鐘（＋選擇性的資料夾名）。不碰其他欄位 */
export function formatMessage(
  episodes: readonly DueEpisode[],
  now: number,
  settings: Pick<LinePushSettings, "includeProject">,
): string {
  const lines = episodes.slice(0, MAX_LINES).map((e) => {
    const name = clean(e.name, MAX_NAME_LENGTH) || "Agent";
    const proj = settings.includeProject ? projectName(e.cwd) : undefined;
    const mins = Math.max(0, Math.floor((now - e.since) / 60_000));
    return `・${name}${proj ? `（${proj}）` : ""}${reasonText(e.reason)}，已 ${mins} 分鐘`;
  });
  if (episodes.length > MAX_LINES) lines.push(`…還有 ${episodes.length - MAX_LINES} 個`);
  const text = ["[AI Monitor] 有 agent 在等你", ...lines].join("\n");
  return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH - 1)}…` : text;
}

/** 從錯誤物件只取 name（TimeoutError / AbortError / TypeError…），絕不取 message 或 cause */
function errorName(err: unknown): string {
  const n = err instanceof Error ? err.name : typeof err;
  return /^[A-Za-z]{1,40}$/.test(n) ? n : "Error";
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Pick<Response, "status" | "ok" | "body">>;

export type LinePushOptions = {
  /** 目前所有 agent */
  agents: () => readonly AgentState[];
  env?: Readonly<Record<string, string | undefined>>;
  settings?: LinePushSettings;
  fetch?: FetchLike;
  now?: () => number;
  log?: { info(msg: string): void; warn(msg: string): void };
  checkIntervalMs?: number;
};

export type LinePush = {
  readonly enabled: boolean;
  /** 檢查一次並視需要推播。永不 reject */
  tick(): Promise<void>;
  start(): void;
  stop(): void;
};

const consoleLog = {
  info: (msg: string) => console.info(msg),
  warn: (msg: string) => console.warn(msg),
};

export function createLinePush(opts: LinePushOptions): LinePush {
  const log = opts.log ?? consoleLog;
  const cred = readCredentials(opts.env ?? process.env);
  if (!cred.ok) {
    log.info(`${LOG_PREFIX} ${cred.reason}，LINE 推播關閉`);
    return { enabled: false, tick: async () => {}, start: () => {}, stop: () => {} };
  }
  // 憑證只存在這個 closure 裡，不掛到回傳物件上
  const { token, to } = cred.creds;
  const settings = opts.settings ?? loadSettings();
  const doFetch: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
  const now = opts.now ?? Date.now;
  const interval = opts.checkIntervalMs ?? CHECK_INTERVAL_MS;

  /** 已處理（推過、或推了但失敗被丟掉）的段落 */
  const handled = new Set<string>();
  /** 每次送出嘗試的時間，滾動一小時 */
  let sentAt: number[] = [];
  let disabled = false;
  let busy = false;
  let timer: NodeJS.Timeout | undefined;

  log.info(
    `${LOG_PREFIX} 已啟用：waiting ≥ ${settings.waitingMinutes} 分鐘推播，每小時最多 ${settings.maxPerHour} 則` +
      `${settings.includeProject ? "，附資料夾名" : ""}`,
  );

  async function send(text: string): Promise<void> {
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await doFetch(PUSH_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ to, messages: [{ type: "text", text }] }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: "error",
      });
    } catch (err) {
      log.warn(`${LOG_PREFIX} 送出失敗（${errorName(err)}），這則丟掉不重試`);
      return;
    }
    // 不讀 body（可能回顯 request 內容）；只釋放連線
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    if (res.ok) return;
    if (res.status === 401 || res.status === 403) {
      disabled = true;
      log.warn(`${LOG_PREFIX} LINE 拒絕憑證（HTTP ${res.status}），本次執行停用推播；請檢查 ${ENV_TOKEN} / ${ENV_TO}`);
      return;
    }
    log.warn(`${LOG_PREFIX} LINE 回應 HTTP ${res.status}，這則丟掉不重試`);
  }

  async function tick(): Promise<void> {
    if (disabled || busy) return;
    busy = true;
    try {
      const t = now();
      const agents = opts.agents();
      // 只留還在進行中的段落：段落結束後 key 不會再出現（新段落 stateSince 不同），清掉避免無限長大
      const live = new Set(agents.filter((a) => a.state === "waiting").map(episodeKey));
      for (const k of handled) if (!live.has(k)) handled.delete(k);

      const due = selectDue(agents, t, settings, handled);
      if (due.length === 0) return;
      sentAt = sentAt.filter((s) => t - s < HOUR_MS);
      // 達上限：先不標記，等視窗空出來時（若還在等）合併成一則再送
      if (sentAt.length >= settings.maxPerHour) return;

      for (const e of due) handled.add(e.key);
      sentAt.push(t);
      await send(formatMessage(due, t, settings));
    } catch (err) {
      log.warn(`${LOG_PREFIX} 檢查失敗（${errorName(err)}）`);
    } finally {
      busy = false;
    }
  }

  return {
    enabled: true,
    tick,
    start() {
      if (timer) return;
      timer = setInterval(() => void tick(), interval);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
      disabled = true;
    },
  };
}

/** index.ts 用：建立並開始定期檢查（未設定憑證時是 no-op） */
export function startLinePush(agents: () => readonly AgentState[]): LinePush {
  const lp = createLinePush({ agents });
  lp.start();
  return lp;
}
