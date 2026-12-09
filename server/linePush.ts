import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentState, LineStatus, WaitingReason } from "@shared/types.js";
import { stalledResident } from "@shared/stall.js";

/**
 * agent 等使用者太久、疑似卡住（store 的 stalled）、今日花費超過預算 → 推一則 LINE 訊息到手機（離開座位時也看得到）。
 *
 * 安全設計（改這個檔之前先讀）：
 * - 憑證只從環境變數讀：AIM_LINE_CHANNEL_TOKEN（Messaging API channel access token）、
 *   AIM_LINE_TO（推播對象 userId）。任一缺漏或格式不對 → 功能關閉。絕不放 config.json、程式碼。
 * - token 絕不出現在 log、例外訊息、回傳值裡：失敗時只記 HTTP status 或錯誤的 name，
 *   不記 fetch 的錯誤訊息／cause（可能夾帶 request 內容），也不讀回應 body。
 * - URL 寫死，不可由設定改（沒有 SSRF／外洩通道）；redirect: "error"，不讓 Authorization 跟著轉址走。
 * - 送出的內容是白名單：agent 顯示名、等待原因／卡住（中文）、幾分鐘、今日花費與預算金額；includeProject 開啟時才加
 *   工作目錄的「資料夾名」（basename，不是完整路徑）。絕不送 detail、error、tasks、完整 cwd。
 * - 401/403 → 本次執行期間停用；429/5xx/逾時/網路錯誤 → 直接丟掉，不重試。任何錯誤都不往外丟。
 * - 額度：每 QUOTA_REFRESH_MS 查一次本月額度（GET，同樣寫死 URL）。只讀這兩個端點的回應 body，
 *   而且只取 type／value／totalUsage 三個數字欄位。剩餘 ≤ quotaReserve 時只送預算通知，用完就全部暫停。
 */

const PUSH_URL = "https://api.line.me/v2/bot/message/push";
const QUOTA_URL = "https://api.line.me/v2/bot/message/quota";
const CONSUMPTION_URL = "https://api.line.me/v2/bot/message/quota/consumption";
/** 多久查一次本月額度；送出成功會先在本地 +1，所以不用查得很勤 */
export const QUOTA_REFRESH_MS = 15 * 60_000;
/** 被 429 擋下後，最快多久重查額度（可能是額度用完） */
export const QUOTA_RETRY_MS = 60_000;
/** 額度回應正常只有幾十字；過長就不解析 */
const MAX_QUOTA_BODY = 2048;
const ENV_TOKEN = "AIM_LINE_CHANNEL_TOKEN";
const ENV_TO = "AIM_LINE_TO";
const REQUEST_TIMEOUT_MS = 10_000;
export const CHECK_INTERVAL_MS = 30_000;
const HOUR_MS = 60 * 60_000;
/** 預算通知送失敗（429／5xx／網路）後多久再試；當天的紀錄只在送成功後才寫 */
export const BUDGET_RETRY_MS = 10 * 60_000;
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
  /**
   * 疑似卡住（working 但太久沒活動）也推。預設關：已經設好 LINE 的人升級後不會突然多出新類型的通知、
   * 也不會跟「等你回覆」搶 maxPerHour 的額度；要的話在 config.json 明確寫 true
   */
  stalled: boolean;
  /** 今日花費超過預算也推（一天一則）；預算取 config.json 的 budget.dailyUsd。預設關，理由同 stalled */
  budget: boolean;
  /** 每日預算（美元）；沒設＝不推預算 */
  dailyUsd: number | null;
  /** 本月剩餘則數 ≤ 這個數時，只送預算通知（保留給最重要的那則）；0＝不保留 */
  quotaReserve: number;
};

export const DEFAULT_SETTINGS: Readonly<LinePushSettings> = Object.freeze({
  waitingMinutes: 10,
  includeProject: false,
  maxPerHour: 6,
  stalled: false,
  budget: false,
  dailyUsd: null,
  quotaReserve: 10,
});

function intInRange(v: unknown, min: number, max: number): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined;
}

function asObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** config.json 的 linePush 區塊（＋根層 budget 區塊）。每個欄位獨立驗證，不合法就用預設值 */
export function parseSettings(raw: unknown, budgetRaw?: unknown): LinePushSettings {
  const o = asObject(raw);
  const usd = asObject(budgetRaw).dailyUsd;
  return {
    waitingMinutes: intInRange(o.waitingMinutes, 1, 24 * 60) ?? DEFAULT_SETTINGS.waitingMinutes,
    includeProject: typeof o.includeProject === "boolean" ? o.includeProject : DEFAULT_SETTINGS.includeProject,
    maxPerHour: intInRange(o.maxPerHour, 1, 60) ?? DEFAULT_SETTINGS.maxPerHour,
    stalled: typeof o.stalled === "boolean" ? o.stalled : DEFAULT_SETTINGS.stalled,
    budget: typeof o.budget === "boolean" ? o.budget : DEFAULT_SETTINGS.budget,
    dailyUsd: typeof usd === "number" && Number.isFinite(usd) && usd > 0 ? usd : null,
    quotaReserve: intInRange(o.quotaReserve, 0, 1000) ?? DEFAULT_SETTINGS.quotaReserve,
  };
}

/** 讀 config.json 的 linePush；檔案不存在或壞掉都退回預設值，不讓推播設定擋住服務啟動 */
export function loadSettings(file: URL | string = new URL("../config.json", import.meta.url)): LinePushSettings {
  try {
    const cfg: unknown = JSON.parse(readFileSync(file, "utf8"));
    const root = asObject(cfg);
    return parseSettings(root.linePush, root.budget);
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

/** 一段 waiting（或一段卡住）：同一個 agent、同一個 stateSince 就是同一段 */
export type DueEpisode = {
  key: string;
  /** waiting（預設）＝等使用者；stalled＝working 但太久沒動靜（since 是最後活動時間） */
  kind?: "waiting" | "stalled";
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
    out.push({ key, kind: "waiting", name: a.name, reason: a.waitingReason, since, cwd: a.cwd });
  }
  return out;
}

/** 卡住段落的 key：跟 waiting 段落分開（前綴不同），同一段 working 只推一次 */
export function stallKey(a: Pick<AgentState, "id" | "stateSince">): string {
  return `stall\u0000${episodeKey(a)}`;
}

/** 純函式：哪些卡住段落現在該推。stalled 由 store 計算，誰算數由 shared/stall.ts 的 stalledResident 決定 */
export function selectStalled(agents: readonly AgentState[], handled: ReadonlySet<string>): DueEpisode[] {
  const out: DueEpisode[] = [];
  for (const a of agents) {
    if (!stalledResident(a)) continue;
    const key = stallKey(a);
    if (handled.has(key)) continue;
    out.push({ key, kind: "stalled", name: a.name, since: a.lastActivityAt ?? a.updatedAt, cwd: a.cwd });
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
    const mins = Number.isFinite(e.since) ? Math.max(0, Math.floor((now - e.since) / 60_000)) : 0;
    const who = `・${name}${proj ? `（${proj}）` : ""}`;
    return e.kind === "stalled" ? `${who}好像卡住了，已 ${mins} 分鐘沒動靜` : `${who}${reasonText(e.reason)}，已 ${mins} 分鐘`;
  });
  if (episodes.length > MAX_LINES) lines.push(`…還有 ${episodes.length - MAX_LINES} 個`);
  const head = episodes.some((e) => e.kind === "stalled") ? "有 agent 需要你看一下" : "有 agent 在等你";
  return truncate([`[AI Monitor] ${head}`, ...lines].join("\n"));
}

function truncate(text: string): string {
  return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH - 1)}…` : text;
}

function usd(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** 預算訊息：只有兩個金額 */
export function formatBudgetMessage(costUsd: number, dailyUsd: number): string {
  return `[AI Monitor] 今日花費 ${usd(costUsd)}，已超過預算 ${usd(dailyUsd)}`;
}

/** 今日用量：date＝本地日期 YYYY-MM-DD，costUsd＝帳本算出的今日新增成本 */
export type BudgetReading = { date: string; costUsd: number };

/** 純函式：這次要不要推預算（開著、有預算、超過、今天還沒推過） */
export function budgetDue(
  reading: BudgetReading | undefined,
  settings: Pick<LinePushSettings, "budget" | "dailyUsd">,
  lastDate: string | null,
): boolean {
  if (!settings.budget || settings.dailyUsd === null || !reading) return false;
  if (!Number.isFinite(reading.costUsd) || reading.costUsd < settings.dailyUsd) return false;
  return reading.date !== lastDate;
}

/** 上次推預算的日期，存在 .data 讓 server 重啟後同一天不會再推一次。讀不到＝null */
export function readBudgetMark(file: string | null): string | null {
  if (!file) return null;
  try {
    const d = (JSON.parse(readFileSync(file, "utf8")) as { date?: unknown }).date;
    return typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
  } catch {
    return null;
  }
}

function writeBudgetMark(file: string | null, date: string): void {
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ date }));
    renameSync(tmp, file);
  } catch {
    // 存不了只是重啟後同一天可能再推一次
  }
}

export const BUDGET_MARK_FILE = fileURLToPath(new URL("../.data/line-budget.json", import.meta.url));

/** 從錯誤物件只取 name（TimeoutError / AbortError / TypeError…），絕不取 message 或 cause */
function errorName(err: unknown): string {
  const n = err instanceof Error ? err.name : typeof err;
  return /^[A-Za-z]{1,40}$/.test(n) ? n : "Error";
}

export type FetchLike = (
  url: string,
  init: RequestInit,
) => Promise<Pick<Response, "status" | "ok" | "body"> & { text?: () => Promise<string> }>;

/** 本月額度。limit＝null 表示方案沒有上限 */
export type LineQuota = { limit: number | null; used: number; checkedAt: number };

/** 純函式：GET /quota 的回應 → 上限（null＝無上限）；格式不對回 undefined */
export function parseQuota(raw: unknown): number | null | undefined {
  const o = asObject(raw);
  if (o.type === "none") return null;
  if (o.type === "limited" && typeof o.value === "number" && Number.isInteger(o.value) && o.value >= 0) return o.value;
  return undefined;
}

/** 純函式：GET /quota/consumption 的回應 → 本月已用則數；格式不對回 undefined */
export function parseConsumption(raw: unknown): number | undefined {
  const v = asObject(raw).totalUsage;
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
}

/** 純函式：剩幾則（無上限或還不知道＝Infinity） */
export function quotaRemaining(q: LineQuota | null): number {
  return q && q.limit !== null ? Math.max(0, q.limit - q.used) : Number.POSITIVE_INFINITY;
}

/** 依剩餘額度決定能送什麼：all＝照常、budget＝只送預算通知、none＝全部暫停 */
export type QuotaGate = "all" | "budget" | "none";

export function quotaGate(remaining: number, reserve: number): QuotaGate {
  if (remaining <= 0) return "none";
  return remaining <= reserve ? "budget" : "all";
}

export type LinePushOptions = {
  /** 目前所有 agent；要帶 store 算好的 stalled（index.ts 用 store.annotated()） */
  agents: () => readonly AgentState[];
  /** 今日用量（預算推播用）；不給就不推預算 */
  budget?: () => BudgetReading | undefined;
  /** 預算推播去重紀錄檔；null＝不落地（測試用）。預設 .data/line-budget.json */
  budgetFile?: string | null;
  env?: Readonly<Record<string, string | undefined>>;
  settings?: LinePushSettings;
  fetch?: FetchLike;
  /** 查額度用的 fetch；預設跟 fetch 相同。null＝不查額度（測試用，額度視為無上限） */
  quotaFetch?: FetchLike | null;
  now?: () => number;
  log?: { info(msg: string): void; warn(msg: string): void };
  checkIntervalMs?: number;
};

export type LinePush = {
  readonly enabled: boolean;
  /** 給畫面顯示：開了沒、本月額度。不含任何憑證 */
  status(): LineStatus;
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
    return { enabled: false, status: () => ({ enabled: false }), tick: async () => {}, start: () => {}, stop: () => {} };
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
  const budgetFile = opts.budgetFile === undefined ? BUDGET_MARK_FILE : opts.budgetFile;
  let budgetSentDate = readBudgetMark(budgetFile);
  /** 預算通知上次失敗的時間：BUDGET_RETRY_MS 內不重試 */
  let budgetFailedAt = Number.NEGATIVE_INFINITY;
  const budgetOn = settings.budget && settings.dailyUsd !== null && opts.budget !== undefined;
  const quotaFetch: FetchLike | null = opts.quotaFetch === undefined ? doFetch : opts.quotaFetch;
  let quota: LineQuota | null = null;
  /** 下次可以查額度的時間（成功或失敗都往後排，不連續打） */
  let quotaNextAt = Number.NEGATIVE_INFINITY;
  /** 上次記 log 的額度狀態：只在變化時記一行 */
  let loggedGate: QuotaGate = "all";

  log.info(
    `${LOG_PREFIX} 已啟用：waiting ≥ ${settings.waitingMinutes} 分鐘推播，每小時最多 ${settings.maxPerHour} 則` +
      `${settings.includeProject ? "，附資料夾名" : ""}` +
      `${settings.stalled ? "，含疑似卡住" : ""}` +
      `${settings.budget && settings.dailyUsd !== null && opts.budget ? `，含超過每日預算 ${usd(settings.dailyUsd)}` : ""}`,
  );

  /** 回傳 LINE 有沒有收下（2xx） */
  async function send(text: string): Promise<boolean> {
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
      return false;
    }
    // 不讀 body（可能回顯 request 內容）；只釋放連線
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    if (res.ok) {
      // 只推給一個對象，一則＝1；本地先記，下次查額度時再對齊
      if (quota) quota = { ...quota, used: quota.used + 1 };
      return true;
    }
    if (res.status === 429) quotaNextAt = Math.min(quotaNextAt, now() + QUOTA_RETRY_MS);
    if (res.status === 401 || res.status === 403) {
      disabled = true;
      log.warn(`${LOG_PREFIX} LINE 拒絕憑證（HTTP ${res.status}），本次執行停用推播；請檢查 ${ENV_TOKEN} / ${ENV_TO}`);
      return false;
    }
    log.warn(`${LOG_PREFIX} LINE 回應 HTTP ${res.status}，這則丟掉不重試`);
    return false;
  }

  /** GET 一個額度端點並解析 JSON；任何失敗回 undefined（只記狀態碼或錯誤名） */
  async function getJson(url: string): Promise<unknown> {
    if (!quotaFetch) return undefined;
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await quotaFetch(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: "error",
      });
    } catch (err) {
      log.warn(`${LOG_PREFIX} 查額度失敗（${errorName(err)}）`);
      return undefined;
    }
    if (!res.ok || !res.text) {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      if (!res.ok) log.warn(`${LOG_PREFIX} 查額度回應 HTTP ${res.status}`);
      return undefined;
    }
    try {
      const text = await res.text();
      return text.length > MAX_QUOTA_BODY ? undefined : (JSON.parse(text) as unknown);
    } catch {
      return undefined;
    }
  }

  async function refreshQuota(t: number): Promise<void> {
    quotaNextAt = t + QUOTA_REFRESH_MS;
    const [q, c] = await Promise.all([getJson(QUOTA_URL), getJson(CONSUMPTION_URL)]);
    const limit = parseQuota(q);
    const used = parseConsumption(c);
    // 兩個都要拿到才更新；拿不到就沿用舊值（或維持未知＝照常送）
    if (limit !== undefined && used !== undefined) quota = { limit, used, checkedAt: t };
  }

  /** 額度狀態變了才記一行，避免每 30 秒洗版 */
  function logGate(gate: QuotaGate): void {
    if (gate === loggedGate) return;
    loggedGate = gate;
    const left = quotaRemaining(quota);
    if (gate === "none") log.warn(`${LOG_PREFIX} LINE 本月訊息額度已用完，暫停推播到額度恢復`);
    else if (gate === "budget") log.warn(`${LOG_PREFIX} LINE 本月額度只剩 ${left} 則，只保留給預算通知`);
    else log.info(`${LOG_PREFIX} LINE 額度恢復，照常推播`);
  }

  async function tick(): Promise<void> {
    if (disabled || busy) return;
    busy = true;
    try {
      const t = now();
      if (quotaFetch && t >= quotaNextAt) await refreshQuota(t);
      const gate = quotaGate(quotaRemaining(quota), settings.quotaReserve);
      logGate(gate);
      if (gate === "none") return;
      const agents = opts.agents();
      // 只留還在進行中的段落：段落結束後 key 不會再出現（新段落 stateSince 不同），清掉避免無限長大。
      // 卡住以「同一段 working」為準：卡住→恢復→又卡住（stateSince 沒變）不重推
      const live = new Set<string>();
      for (const a of agents) {
        if (a.state === "waiting") live.add(episodeKey(a));
        else if (a.state === "working") live.add(stallKey(a));
      }
      for (const k of handled) if (!live.has(k)) handled.delete(k);

      const due = [...selectDue(agents, t, settings, handled), ...(settings.stalled ? selectStalled(agents, handled) : [])];
      // 沒開預算推播就不讀用量
      const reading = budgetOn && t - budgetFailedAt >= BUDGET_RETRY_MS ? opts.budget?.() : undefined;
      const budgetNow = budgetDue(reading, settings, budgetSentDate);
      if (due.length === 0 && !budgetNow) return;
      sentAt = sentAt.filter((s) => t - s < HOUR_MS);

      // 達上限：先不標記，等視窗空出來時（若還在）合併成一則再送
      // 額度只剩保留量：waiting／卡住先不送也不標記（額度回來時若還在等，會照常送）
      if (due.length > 0 && gate === "all" && sentAt.length < settings.maxPerHour) {
        for (const e of due) handled.add(e.key);
        sentAt.push(t);
        await send(formatMessage(due, t, settings));
      }
      if (budgetNow && reading && settings.dailyUsd !== null && !disabled && sentAt.length < settings.maxPerHour) {
        // 跟 waiting 不同：超支一天只觸發一次，丟掉就整天都不知道，所以送成功才記錄，失敗隔 BUDGET_RETRY_MS 再試。
        // 失敗的重試不佔每小時上限：LINE 故障一小時，6 次重試就會把等待通知的額度吃光
        if (await send(formatBudgetMessage(reading.costUsd, settings.dailyUsd))) {
          sentAt.push(t);
          budgetSentDate = reading.date;
          writeBudgetMark(budgetFile, reading.date);
        } else {
          budgetFailedAt = t;
        }
      }
    } catch (err) {
      log.warn(`${LOG_PREFIX} 檢查失敗（${errorName(err)}）`);
    } finally {
      busy = false;
    }
  }

  return {
    enabled: true,
    status(): LineStatus {
      if (disabled) return { enabled: false };
      const remaining = quotaRemaining(quota);
      return {
        enabled: true,
        quota: quota
          ? {
              limit: quota.limit,
              used: quota.used,
              remaining: Number.isFinite(remaining) ? remaining : null,
              checkedAt: quota.checkedAt,
            }
          : null,
        reserve: settings.quotaReserve,
        gate: quotaGate(remaining, settings.quotaReserve),
      };
    },
    tick,
    start() {
      if (timer) return;
      timer = setInterval(() => void tick(), interval);
      timer.unref?.();
      // 一啟動就查一次額度，畫面不用等 30 秒（只查額度，推播照原本節奏）
      if (quotaFetch) void refreshQuota(now()).catch(() => {});
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
      disabled = true;
    },
  };
}

/** index.ts 用：建立並開始定期檢查（未設定憑證時是 no-op） */
export function startLinePush(agents: () => readonly AgentState[], budget?: () => BudgetReading | undefined): LinePush {
  const lp = createLinePush({ agents, budget });
  lp.start();
  return lp;
}
