import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentState, DaySummary, HistoryEvent, TodaySummary } from "@shared/types.js";

export const HISTORY_FILE = fileURLToPath(new URL("../.data/history.jsonl", import.meta.url));

/** 超過就 rotate 成 .1（只保留一份舊檔） */
export const HISTORY_ROTATE_BYTES = 5 * 1024 * 1024;
/** error 摘要上限 */
export const MAX_ERROR_CHARS = 120;
/** GET /api/history 一次最多回這麼多筆（取最新）。今日摘要不套這個上限 */
export const HISTORY_LIMIT = 5000;

/** server-start 標記事件的固定 id */
export const SERVER_MARKER_ID = "server";

/** 本地今天 00:00（epoch ms） */
export function startOfToday(now: number = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 由前後兩次的 agent 快照算出 state 轉換事件：進場、離場、state 變化。心跳不產生事件。 */
export function diffHistory(
  prev: ReadonlyMap<string, AgentState>,
  next: ReadonlyMap<string, AgentState>,
  ts: number,
): HistoryEvent[] {
  const out: HistoryEvent[] = [];
  for (const [id, a] of next) {
    const before = prev.get(id);
    if (!before) out.push(toEvent(a, ts, null, a.state));
    else if (before.state !== a.state) out.push(toEvent(a, ts, before.state, a.state));
  }
  for (const [id, a] of prev) {
    if (!next.has(id)) out.push(toEvent(a, ts, a.state, null));
  }
  return out;
}

/** 跨日快照：每個 agent 一筆 from === to === 當下 state 的事件 */
export function snapshotHistory(agents: Iterable<AgentState>, ts: number): HistoryEvent[] {
  const out: HistoryEvent[] = [];
  for (const a of agents) out.push(toEvent(a, ts, a.state, a.state));
  return out;
}

/** shutdown：替每個在場 agent 寫一筆離場事件（from 為當下 state、to=null） */
export function shutdownHistory(agents: Iterable<AgentState>, ts: number): HistoryEvent[] {
  const out: HistoryEvent[] = [];
  for (const a of agents) out.push(toEvent(a, ts, a.state, null));
  return out;
}

/** server 啟動標記。見 HistoryEvent.marker */
export function serverStartEvent(ts: number, lastAliveAt?: number): HistoryEvent {
  const e: HistoryEvent = { ts, id: SERVER_MARKER_ID, name: "server", kind: "resident", from: null, to: null, marker: "server-start" };
  if (typeof lastAliveAt === "number" && Number.isFinite(lastAliveAt)) e.lastAliveAt = lastAliveAt;
  return e;
}

/** 不存 detail（可能含使用者內容）；只在轉成 error 時存一行錯誤摘要 */
function toEvent(a: AgentState, ts: number, from: HistoryEvent["from"], to: HistoryEvent["to"]): HistoryEvent {
  const ev: HistoryEvent = { ts, id: a.id, name: a.name, kind: a.kind, from, to };
  if (a.parent) ev.parent = a.parent;
  if (a.cwd) ev.cwd = a.cwd;
  if (to === "error" && typeof a.error === "string" && a.error) ev.error = a.error.slice(0, MAX_ERROR_CHARS);
  return ev;
}

// ---------- 今日快取 ----------

type Cache = {
  /** 快取涵蓋的「今天 00:00」；跨日時過濾掉昨天的 */
  dayStart: number;
  events: HistoryEvent[];
  ready: boolean;
  /** 載入進行中時 append 進來的事件，載入完成後併入 */
  pending: HistoryEvent[];
  loading?: Promise<void>;
};

const caches = new Map<string, Cache>();

/** 測試用：清掉快取（不給檔案就全清） */
export function resetHistoryCache(file?: string): void {
  if (file === undefined) caches.clear();
  else caches.delete(file);
}

function rollDay(c: Cache, now: number): void {
  const day = startOfToday(now);
  if (day !== c.dayStart) {
    c.dayStart = day;
    c.events = c.events.filter((e) => e.ts >= day);
  }
}

/** 追加事件到 jsonl（同步，shutdown 時要能在 exit 前落地）；失敗只 warn，絕不讓 server 崩 */
export function appendHistory(file: string, events: HistoryEvent[]): void {
  if (events.length === 0) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    try {
      if (statSync(file).size > HISTORY_ROTATE_BYTES) renameSync(file, file + ".1");
    } catch {
      // 檔案還不存在或 rename 失敗，都不擋寫入
    }
    appendFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  } catch (err) {
    console.warn("[history] 寫入失敗:", err);
    return;
  }
  const c = caches.get(file);
  if (!c) return;
  if (c.ready) {
    rollDay(c, Date.now());
    c.events.push(...events);
  } else {
    c.pending.push(...events);
  }
}

/** 舊版會把 detail（內容文字）寫進檔案：讀出時剝掉；舊的 error 事件把摘要搬到 error 欄位 */
function sanitize(e: HistoryEvent & { detail?: unknown }): HistoryEvent {
  const { detail, ...rest } = e;
  if (rest.to === "error" && rest.error === undefined && typeof detail === "string" && detail) {
    return { ...rest, error: detail.slice(0, MAX_ERROR_CHARS) };
  }
  return rest;
}

async function readJsonl(file: string): Promise<HistoryEvent[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return [];
  }
  return parseJsonlText(text);
}

function parseJsonlText(text: string): HistoryEvent[] {
  const out: HistoryEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const e = JSON.parse(line) as HistoryEvent;
      if (typeof e.ts === "number" && typeof e.id === "string") out.push(sanitize(e));
    } catch {
      // 壞行略過
    }
  }
  return out;
}

/**
 * 非同步讀 ts >= since 的事件（含 rotate 出去的 .1），依時間排序，超過 limit 取最新的。
 * 不快取；今天的事件請用 readTodayEvents。
 */
export async function readHistory(file: string, since: number, limit: number = HISTORY_LIMIT): Promise<HistoryEvent[]> {
  const [old, cur] = await Promise.all([readJsonl(file + ".1"), readJsonl(file)]);
  const all = [...old, ...cur].filter((e) => e.ts >= since);
  all.sort((a, b) => a.ts - b.ts);
  return all.length > limit ? all.slice(all.length - limit) : all;
}

/**
 * 今天（本地 00:00 起）的全部事件，記憶體快取。
 * 第一次呼叫非同步載入；之後 appendHistory 會同步更新快取，跨日自動丟掉昨天的。
 * 回傳的陣列是快取本體，呼叫端不得修改。不套筆數上限（今日摘要要完整資料）。
 */
export async function readTodayEvents(file: string, now: number = Date.now()): Promise<HistoryEvent[]> {
  let c = caches.get(file);
  if (!c) {
    const created: Cache = { dayStart: startOfToday(now), events: [], ready: false, pending: [] };
    c = created;
    caches.set(file, created);
    created.loading = readHistory(file, created.dayStart, Number.POSITIVE_INFINITY).then((loaded) => {
      // 載入期間的 append 可能已經在檔案裡（被讀到）也在 pending 裡：用內容去重
      const seen = new Set(loaded.map((e) => JSON.stringify(e)));
      const extra = created.pending.filter((e) => !seen.has(JSON.stringify(e)));
      created.events = [...loaded, ...extra].sort((a, b) => a.ts - b.ts);
      created.pending = [];
      created.ready = true;
    });
  }
  if (!c.ready) await c.loading;
  rollDay(c, now);
  return c.events;
}

/**
 * server-start 標記處，開著的段落該結束在哪：上一輪最後存活時間（心跳，marker.lastAliveAt）；
 * 沒有心跳就退回前一筆非標記事件。心跳比前一筆事件舊（寫入失敗等）時以事件為準，也不得超過標記本身。
 */
export function markerEnd(marker: HistoryEvent, lastEventTs: number): number {
  const alive = typeof marker.lastAliveAt === "number" ? Math.max(marker.lastAliveAt, lastEventTs) : lastEventTs;
  return Math.min(alive, marker.ts);
}

type Seg = { state: HistoryEvent["to"]; since: number };

/**
 * 今日摘要，純函式。
 *
 * - 常駐 agent：working/waiting 累積時間，由 state 轉換事件切段，進行中的段落算到 now。
 *   窗口內第一筆事件若 from 非 null（今天以前就在場），把 from 的狀態視為從 since 起算。
 * - 臨時人力：kind === "transient" 的進場／離場配對；進場時已有未結束的同 id（server 重啟後重新進場）
 *   不重複計數，只把前段在重啟時結清、新段另起。
 * - server-start 標記：server 停機期間沒人記錄，不能算成工作時間。遇到標記就把所有仍開著的段落
 *   （常駐與臨時）結束在 markerEnd()：標記帶的 lastAliveAt（心跳），沒有就是「標記前最後一筆事件的 ts」。
 *   正常關閉時 shutdown 已寫了離場事件，這裡處理的是被強制結束、沒來得及寫離場的情況。
 * - 臨時人力 count 以 id 去重：跨重啟同 id 再進場不重複計數。
 * - usage：直接加總「目前」store 內各 agent 的 usage。這是近似值 ——
 *   今天以前就啟動的 session，其累計量也被算進來；已離場的 agent 則不在內。
 */
export function computeTodaySummary(
  events: readonly HistoryEvent[],
  current: readonly AgentState[],
  since: number,
  now: number,
): TodaySummary {
  const w = summarizeWindow(events, since, now);
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 };
  for (const a of current) {
    if (!a.usage) continue;
    usage.inputTokens += a.usage.inputTokens;
    usage.outputTokens += a.usage.outputTokens;
    usage.cacheReadTokens += a.usage.cacheReadTokens;
    usage.cacheCreationTokens += a.usage.cacheCreationTokens;
    usage.costUsd += a.usage.costUsd ?? 0;
  }
  return { since, agents: w.agents, subagents: w.subagents, usage };
}

/**
 * 時間窗口 [since, end) 的 agent／subagent 統計，純函式（computeTodaySummary 與逐日統計共用）。
 * 窗口內仍開著的段落結束在 end。tailMarker：窗口之後的第一筆 server-start 標記（可省略），
 * 讓「強制結束、跨過午夜才重啟」的段落結在心跳時間，而不是被撐到窗口結尾。
 */
function summarizeWindow(
  events: readonly HistoryEvent[],
  since: number,
  end: number,
  tailMarker?: HistoryEvent,
): Pick<TodaySummary, "agents" | "subagents"> {
  const now = end;
  const sorted = events.filter((e) => e.ts >= since && e.ts < end);
  if (tailMarker) sorted.push(tailMarker);
  sorted.sort((a, b) => a.ts - b.ts);

  const residents = new Map<string, TodaySummary["agents"][number] & { seg?: Seg }>();
  const byType: TodaySummary["subagents"]["byType"] = {};
  let subCount = 0;
  let subTotal = 0;
  /** 今天已計數的臨時人力 id：跨重啟同 id 再進場、或強制結束後再進場，count 都只加一次（時間照段落累加） */
  const counted = new Set<string>();
  const countSub = (id: string, name: string): void => {
    if (counted.has(id)) return;
    counted.add(id);
    subCount++;
    (byType[name] ??= { count: 0, totalMs: 0 }).count++;
  };
  const openSub = new Map<string, { name: string; since: number }>();

  const closeResident = (r: NonNullable<ReturnType<typeof residents.get>>, at: number): void => {
    if (!r.seg) return;
    const dur = Math.max(0, at - r.seg.since);
    if (r.seg.state === "working") r.workingMs += dur;
    else if (r.seg.state === "waiting") r.waitingMs += dur;
    r.seg = undefined;
  };
  const closeSub = (id: string, at: number): void => {
    const o = openSub.get(id);
    if (!o) return;
    const dur = Math.max(0, at - o.since);
    subTotal += dur;
    const t = (byType[o.name] ??= { count: 0, totalMs: 0 });
    t.totalMs += dur;
    openSub.delete(id);
  };

  /** 標記前最後一筆（非標記）事件的 ts */
  let lastTs = since;

  for (const e of sorted) {
    if (e.marker === "server-start") {
      const stop = Math.min(markerEnd(e, lastTs), now);
      for (const r of residents.values()) {
        if (r.seg) {
          closeResident(r, stop);
          r.lastSeen = Math.max(r.lastSeen, stop);
        }
      }
      for (const id of [...openSub.keys()]) closeSub(id, stop);
      continue;
    }
    lastTs = e.ts;

    if (e.kind === "transient") {
      if (e.to !== null) {
        if (!openSub.has(e.id)) {
          countSub(e.id, e.name);
          // 今天以前就在場（from 非 null）的，時間從 since 起算
          openSub.set(e.id, { name: e.name, since: e.from === null ? e.ts : since });
        } else if (e.from === null) {
          // 重新進場：結清舊段、換新段，不重複計數
          closeSub(e.id, e.ts);
          openSub.set(e.id, { name: e.name, since: e.ts });
        }
      } else {
        if (!openSub.has(e.id)) {
          // 今天以前就進場的：離場前的時間從 since 起算，且算一位
          countSub(e.id, e.name);
          openSub.set(e.id, { name: e.name, since });
        }
        closeSub(e.id, e.ts);
      }
      continue;
    }

    let r = residents.get(e.id);
    if (!r) {
      r = {
        id: e.id,
        name: e.name,
        kind: e.kind,
        cwd: e.cwd,
        workingMs: 0,
        waitingMs: 0,
        firstSeen: e.from === null ? e.ts : since,
        lastSeen: e.ts,
      };
      if (e.from !== null) r.seg = { state: e.from, since };
      residents.set(e.id, r);
    }
    closeResident(r, e.ts);
    r.name = e.name;
    if (e.cwd) r.cwd = e.cwd;
    r.lastSeen = e.ts;
    if (e.to !== null) r.seg = { state: e.to, since: e.ts };
  }

  for (const r of residents.values()) {
    if (r.seg) r.lastSeen = now;
    closeResident(r, now);
  }
  for (const id of [...openSub.keys()]) closeSub(id, now);

  return {
    agents: [...residents.values()].map(({ seg: _seg, ...rest }) => rest),
    subagents: { count: subCount, totalMs: subTotal, byType },
  };
}

// ---------- 逐日統計 ----------

/** 逐日統計最多幾天 */
export const MAX_SUMMARY_DAYS = 30;

/** days 必須是 1..30 的整數字串；沒給＝7。不合法回 null */
export function parseDays(q: unknown): number | null {
  if (q === undefined) return 7;
  if (typeof q !== "string" || !/^\d{1,3}$/.test(q)) return null;
  const n = Number(q);
  return n >= 1 && n <= MAX_SUMMARY_DAYS ? n : null;
}

/** 近 N 天（含今天）的本地日期，舊→新。跟逐日統計用同一個 dayStartOffset，兩張表的日期範圍才會一致 */
export function recentDates(days: number, now: number): string[] {
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) out.push(localDateKey(dayStartOffset(now, -i)));
  return out;
}

/** 本地日期 YYYY-MM-DD */
export function localDateKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 本地 00:00 起算偏移 offsetDays 天的 00:00（用 setDate，DST 當天不是 24 小時） */
export function dayStartOffset(now: number, offsetDays: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offsetDays);
  return d.getTime();
}

const EMPTY_USAGE: DaySummary["usage"] = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 };

/**
 * 單日 [dayStart, dayEnd) 的統計。開著的段落結束在 min(dayEnd, now)；未來的日子是空的。
 * events 需涵蓋該日與其後（用來找窗口後的 server-start 標記），可以多給。
 * usage 由呼叫端（用量帳本）提供，沒有就是 0。
 */
export function computeDaySummary(
  events: readonly HistoryEvent[],
  dayStart: number,
  dayEnd: number,
  now: number,
  usage?: DaySummary["usage"],
): DaySummary {
  const end = Math.min(dayEnd, now);
  let tail: HistoryEvent | undefined;
  if (end >= dayEnd) {
    // 窗口之後第一筆事件若是 server-start 標記，開著的段落要結在它的心跳
    let best: HistoryEvent | undefined;
    for (const e of events) if (e.ts >= dayEnd && (!best || e.ts < best.ts)) best = e;
    if (best?.marker === "server-start") tail = best;
  }
  const w = end > dayStart ? summarizeWindow(events, dayStart, end, tail) : { agents: [], subagents: { count: 0, totalMs: 0, byType: {} } };
  let workingMs = 0;
  let waitingMs = 0;
  for (const a of w.agents) {
    if (a.kind !== "resident") continue;
    workingMs += a.workingMs;
    waitingMs += a.waitingMs;
  }
  return {
    date: localDateKey(dayStart),
    since: dayStart,
    workingMs,
    waitingMs,
    subagents: { count: w.subagents.count, totalMs: w.subagents.totalMs },
    usage: usage ?? { ...EMPTY_USAGE },
  };
}

/** 第一個 ts >= t 的索引（events 需已依 ts 排序） */
function lowerBound(events: readonly HistoryEvent[], t: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid]!.ts < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function isSorted(events: readonly HistoryEvent[]): boolean {
  for (let i = 1; i < events.length; i++) if (events[i - 1]!.ts > events[i]!.ts) return false;
  return true;
}

/**
 * 單日統計（不含用量）；events 必須已依 ts 排序。與 computeDaySummary 語意相同，
 * 但用二分搜尋切出該日區間，窗口後的第一筆事件就是 sorted[lowerBound(dayEnd)]。
 * lim：窗口後第一筆事件的 ts（沒有就 undefined）——結果只依賴 ts < lim 的事件，快取失效用。
 */
function dayCore(sorted: readonly HistoryEvent[], dayStart: number, dayEnd: number, now: number): { sum: DaySummary; lim: number | undefined } {
  const end = Math.min(dayEnd, now);
  const next = sorted[lowerBound(sorted, dayEnd)];
  let w: Pick<TodaySummary, "agents" | "subagents"> = { agents: [], subagents: { count: 0, totalMs: 0, byType: {} } };
  if (end > dayStart) {
    const tail = end >= dayEnd && next?.marker === "server-start" ? next : undefined;
    w = summarizeWindow(sorted.slice(lowerBound(sorted, dayStart), lowerBound(sorted, end)), dayStart, end, tail);
  }
  return { sum: toDaySummary(w, dayStart, undefined), lim: next?.ts };
}

function toDaySummary(w: Pick<TodaySummary, "agents" | "subagents">, dayStart: number, usage: DaySummary["usage"] | undefined): DaySummary {
  let workingMs = 0;
  let waitingMs = 0;
  for (const a of w.agents) {
    if (a.kind !== "resident") continue;
    workingMs += a.workingMs;
    waitingMs += a.waitingMs;
  }
  return {
    date: localDateKey(dayStart),
    since: dayStart,
    workingMs,
    waitingMs,
    subagents: { count: w.subagents.count, totalMs: w.subagents.totalMs },
    usage: usage ?? { ...EMPTY_USAGE },
  };
}

/** 最近 days 天（含今天），舊→新，空的日子也會有一筆。usageFor：本地日期 → 當日用量。單趟：二分切日，O(N + days·k) */
export function computeDays(
  events: readonly HistoryEvent[],
  days: number,
  now: number,
  usageFor?: (date: string) => DaySummary["usage"] | undefined,
): DaySummary[] {
  const sorted = isSorted(events) ? events : [...events].sort((a, b) => a.ts - b.ts);
  const out: DaySummary[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const start = dayStartOffset(now, -i);
    const end = dayStartOffset(now, -i + 1);
    out.push(withUsage(dayCore(sorted, start, end, now).sum, usageFor));
  }
  return out;
}

/** 過去日子的工作／等待統計封存檔（見 HistoryDaysIndex 的說明） */
export const DAYS_ARCHIVE_FILE = fileURLToPath(new URL("../.data/days-archive.json", import.meta.url));
/** 封存保留天數；畫面最多看 MAX_SUMMARY_DAYS 天，多留一些給之後的週報／月報 */
export const ARCHIVE_RETENTION_DAYS = 90;
/** 一天結束後要再等這麼久才封存：晚到（亂序）的事件還有機會被算進去 */
export const ARCHIVE_GRACE_MS = 60 * 60_000;

type ArchivedDay = Omit<DaySummary, "usage">;

function isNonNeg(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function parseArchivedDay(date: string, v: unknown): ArchivedDay | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const sub = o.subagents as Record<string, unknown> | undefined;
  if (!isNonNeg(o.since) || !isNonNeg(o.workingMs) || !isNonNeg(o.waitingMs) || !sub || !isNonNeg(sub.count) || !isNonNeg(sub.totalMs)) return null;
  return { date, since: o.since, workingMs: o.workingMs, waitingMs: o.waitingMs, subagents: { count: sub.count, totalMs: sub.totalMs } };
}

/** 讀封存檔；不存在或壞掉回空的（只是少了封存，不影響服務） */
export function readDaysArchive(file: string | null): Map<string, ArchivedDay> {
  const out = new Map<string, ArchivedDay>();
  if (!file) return out;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; days?: unknown };
    if (raw?.version !== 1 || !raw.days || typeof raw.days !== "object") return out;
    for (const [date, v] of Object.entries(raw.days as Record<string, unknown>)) {
      const d = parseArchivedDay(date, v);
      if (d) out.set(date, d);
    }
  } catch {
    // 沒有封存檔或壞檔：從空的開始
  }
  return out;
}

function withUsage(sum: DaySummary, usageFor?: (date: string) => DaySummary["usage"] | undefined): DaySummary {
  return { ...sum, subagents: { ...sum.subagents }, usage: usageFor?.(sum.date) ?? { ...EMPTY_USAGE } };
}

/**
 * GET /api/summary/days 用的索引：增量讀 history 檔 + 過去日子的摘要快取。
 *
 * 讀檔：記憶體保留已排序的事件。每次 refresh 先 stat——
 * - .1 的 (ino,size,mtime) 變了（rotate）或目前檔比已讀位移小（被截斷／換檔）→ 全部重讀、清空快取；
 * - 目前檔變大 → 只讀新增的完整行（位移推進到最後一個換行，半行留到下次）；沒變 → 不讀檔。
 * 快取：只存「已完整結束（dayEnd <= now）且窗口後已有事件」的日子（今天一律重算；窗口後還沒有事件時，
 * 之後可能冒出 server-start 標記改變結果，所以不存）。條目記 lim＝窗口後第一筆事件的 ts，
 * 結果只取決於 ts < lim 的事件。檔案是 append-only，新事件通常 ts=現在，不會影響過去日子；
 * 但為了正確，增量讀到的新事件若最小 ts < 某條目的 lim（遲到的舊 ts 事件，或亂序），就丟掉該條目。
 * 用量（帳本）每次現取、不進快取。
 */
export class HistoryDaysIndex {
  private events: HistoryEvent[] = [];
  private loaded = false;
  private oldSig = "";
  private offset = 0;
  private cache = new Map<string, { sum: DaySummary; lim: number }>();
  private chain: Promise<unknown> = Promise.resolve();
  /** 目前檔＋.1 裡最早的事件時間（過濾掉 30 天以前之前）。比某天 00:00 早＝那天的歷史是完整的 */
  private earliestTs = Infinity;
  /**
   * this.events 從這個時間開始（fullLoad 時的 30 天視窗起點）。這天 00:00 之前的事件被過濾掉了，
   * 所以「這一天」算不到前一天延續過來的狀態（例如 23:00 開始工作一路做到隔天）——它不能封存。
   */
  private eventsFrom = Infinity;
  private archive: Map<string, ArchivedDay>;

  /**
   * archiveFile：過去日子的封存檔。history.jsonl 滿 5 MB 就輪替、只留一份 .1，
   * 用量大時 30 天前半段的原始事件會被丟掉。所以一天結束（加 ARCHIVE_GRACE_MS）、
   * 而且當下的歷史完整涵蓋那天時，就把那天的工作／等待統計封存起來，之後一律用封存值。
   * 歷史已經不完整的日子不封存 —— 寧可顯示現有的資料，也不把殘缺的數字永久寫死。
   * 成本不封存：它本來就來自用量帳本（保留 60 天）。null＝不封存（測試用）。
   */
  constructor(
    private file: string,
    private archiveFile: string | null = null,
  ) {
    this.archive = readDaysArchive(archiveFile);
  }

  /** 測試用：快取目前條目數 */
  get cachedDays(): number {
    return this.cache.size;
  }

  async days(days: number, now: number, usageFor?: (date: string) => DaySummary["usage"] | undefined): Promise<DaySummary[]> {
    const run = this.chain.then(() => this.refresh(now));
    this.chain = run.catch(() => undefined);
    await run;
    const out: DaySummary[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const start = dayStartOffset(now, -i);
      const end = dayStartOffset(now, -i + 1);
      const key = localDateKey(start);
      const archived = this.archive.get(key);
      if (archived) {
        out.push(withUsage({ ...archived, usage: { ...EMPTY_USAGE } }, usageFor));
        continue;
      }
      let sum = this.cache.get(key)?.sum;
      if (!sum) {
        const c = dayCore(this.events, start, end, now);
        sum = c.sum;
        if (end <= now && c.lim !== undefined) this.cache.set(key, { sum, lim: c.lim });
      }
      if (this.archivable(start, end, now)) this.toArchive(key, sum);
      out.push(withUsage(sum, usageFor));
    }
    this.saveArchive(now);
    return out;
  }

  private archiveDirty = false;

  /**
   * 能不能封存：一天結束超過 ARCHIVE_GRACE_MS、原始歷史涵蓋到那天 00:00 之前（沒被輪替掉），
   * 而且那天不是記憶體裡最舊的一天（最舊那天缺前一天延續過來的狀態，數字可能偏低）。
   */
  private archivable(start: number, end: number, now: number): boolean {
    return end + ARCHIVE_GRACE_MS <= now && this.earliestTs <= start && start > this.eventsFrom;
  }

  /**
   * 把能封存的過去日子都封存起來（不需要有人打開多日檢視）。index.ts 定時呼叫：
   * 否則很久沒看多日檢視時，history.jsonl 輪替兩次後那些日子的原始事件就沒了。
   */
  async archivePending(now: number): Promise<void> {
    await this.days(MAX_SUMMARY_DAYS, now);
  }

  private toArchive(key: string, sum: DaySummary): void {
    const { usage: _usage, ...rest } = sum;
    this.archive.set(key, { ...rest, subagents: { ...rest.subagents } });
    this.archiveDirty = true;
  }

  /** 有新封存才寫；順便丟掉超過保留天數的。原子寫入，失敗只 warn */
  private saveArchive(now: number): void {
    if (!this.archiveFile || !this.archiveDirty) return;
    const cutoff = localDateKey(dayStartOffset(now, -ARCHIVE_RETENTION_DAYS));
    for (const k of [...this.archive.keys()]) if (k < cutoff) this.archive.delete(k);
    try {
      mkdirSync(dirname(this.archiveFile), { recursive: true });
      const tmp = `${this.archiveFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, days: Object.fromEntries(this.archive) }));
      renameSync(tmp, this.archiveFile);
      this.archiveDirty = false;
    } catch (err) {
      console.warn("[history] 寫入每日封存失敗:", err);
    }
  }

  private async refresh(now: number): Promise<void> {
    let sig = "none";
    try {
      const st = await stat(this.file + ".1");
      sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      // 沒有 .1
    }
    let size = 0;
    try {
      size = (await stat(this.file)).size;
    } catch {
      // 目前檔不存在
    }
    if (!this.loaded || sig !== this.oldSig || size < this.offset) {
      await this.fullLoad(sig, now);
      return;
    }
    if (size === this.offset) return;
    const { events, consumed } = await readFrom(this.file, this.offset, size);
    this.offset += consumed;
    if (events.length === 0) return;
    let prev = this.events.length > 0 ? this.events[this.events.length - 1]!.ts : -Infinity;
    let minTs = Infinity;
    let ordered = true;
    for (const e of events) {
      if (e.ts < minTs) minTs = e.ts;
      if (e.ts < prev) ordered = false;
      prev = e.ts;
      this.events.push(e);
    }
    if (!ordered) this.events.sort((a, b) => a.ts - b.ts);
    for (const [k, v] of this.cache) if (minTs < v.lim) this.cache.delete(k);
  }

  private async fullLoad(sig: string, now: number): Promise<void> {
    this.cache.clear();
    const [old, cur] = await Promise.all([readJsonl(this.file + ".1"), readFrom(this.file, 0, Infinity)]);
    const cutoff = dayStartOffset(now, -(MAX_SUMMARY_DAYS - 1));
    const all = [...old, ...cur.events];
    this.earliestTs = all.reduce((m, e) => (e.ts < m ? e.ts : m), Infinity);
    this.events = all.filter((e) => e.ts >= cutoff).sort((a, b) => a.ts - b.ts);
    this.eventsFrom = cutoff;
    this.offset = cur.consumed;
    this.oldSig = sig;
    this.loaded = true;
  }
}

/** 從 from 讀到 to（或檔尾）的完整行；回傳事件與實際消耗的位元組（止於最後一個換行） */
async function readFrom(file: string, from: number, to: number): Promise<{ events: HistoryEvent[]; consumed: number }> {
  let fh;
  try {
    fh = await open(file, "r");
  } catch {
    return { events: [], consumed: 0 };
  }
  try {
    const size = (await fh.stat()).size;
    const len = Math.max(0, Math.min(size, to) - from);
    if (len === 0) return { events: [], consumed: 0 };
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const { bytesRead } = await fh.read(buf, got, len - got, from + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    const nl = buf.subarray(0, got).lastIndexOf(0x0a);
    if (nl < 0) return { events: [], consumed: 0 };
    return { events: parseJsonlText(buf.toString("utf8", 0, nl + 1)), consumed: nl + 1 };
  } catch {
    return { events: [], consumed: 0 };
  } finally {
    await fh.close();
  }
}
