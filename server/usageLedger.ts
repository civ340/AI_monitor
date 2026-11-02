import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentState } from "@shared/types.js";
import { localDateKey } from "./history.js";

/**
 * 每日用量帳本。history.jsonl 沒有 usage，而 AgentUsage 是「每個 session 的累計值」，
 * 所以每次觀察到某 agent 的累計用量，就和它「上一次的觀察值」相減，把增量記在當天（本地日期）。
 *
 * 語意（刻意保守：會少算、不會多算）：
 * - 某 agent 第一次被觀察到時只記下基準，不算增量。monitor 啟動時已在跑的 session、
 *   或進場前已花掉的用量不會算進來。
 * - 之後每次觀察：增量 = 現值 − 上次值，記在「觀察當下」的本地日期。跨日的 session，
 *   昨天最後一次的值就是今天的基準（基準 = 該 agent 在更早日期的最後值）。
 * - token 欄位任一變小＝session 重啟／重置：這次 token 與成本增量都記 0，token 與成本基準都以現值為新基準
 *   （舊成本屬於另一個 session，不能拿來相減）；現值成本未知則成本基準歸零且標為未知。永不為負。
 * - 反過來，成本變小但 token 沒變小，同樣視為重啟（成本是更強的訊號）：成本與 token 這次增量都記 0，
 *   兩者都重設基準。原則是「寧可少算、不多算」：重啟後新 session 的用量可能剛好超過舊值，
 *   若只重設成本、仍照算 token 差，會把兩個不相干 session 的差額算進來。
 * - 成本（costUsd）缺漏或非有限數值＝「未知」：保留上次成本基準、這次不加成本增量（不當成 0）。
 *   成本基準只在「真的數值變小」時重設；成本第一次出現時只當基準，不算增量。
 * - 成本來源切換（token 估算 ↔ Claude Code 原生值）：兩種算法的數字本來就不同，這次成本增量記 0、
 *   以現值為新成本基準；token 照常相減（不當成重啟）。
 * - 原生成本是「每個 Claude Code process」的累計，不像 token 跟著 transcript 單調遞增：resume 會從 0 重算，
 *   兩個 process 開同一個 session、或背景寫入順序顛倒，觀察值都可能忽高忽低。所以原生成本用「高水位」：
 *   成本基準＝看過的最高值，只算超過高水位的部分；值掉下來時成本增量記 0、token 照算（不當成重啟）。
 *   掉下來的值若一路不再回到高水位、且持續 NATIVE_REBASE_MS 以上（例如 resume 後的新 process），
 *   才以當下值為新高水位 —— 這段期間的花費會少算，但忽高忽低時絕不會重複算。
 * - monitor 沒開的期間花掉的用量，會在下次觀察時整筆算在「下次觀察那天」。
 *
 * 只存 agent id、數字與日期，不存任何文字內容。檔案壞掉就從空帳本開始，不會崩。
 */
export const USAGE_FILE = fileURLToPath(new URL("../.data/usage-daily.json", import.meta.url));
/** 保留天數；更早的日期與久未出現的 agent 基準會被丟掉 */
export const USAGE_RETENTION_DAYS = 60;
/** 原生成本掉到高水位以下、且持續這麼久沒回去，才改用較低的值當新基準（見上方說明） */
export const NATIVE_REBASE_MS = 10 * 60 * 1000;

export type UsageNums = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; costUsd: number };

/** [input, output, cacheRead, cacheCreation, cost] */
type Tuple = [number, number, number, number, number];
type Ledger = {
  version: 1;
  /** date → 當天各 agent 的增量加總（agent id → tuple） */
  days: Record<string, Record<string, Tuple>>;
  /** agent id → 最後一次觀察（日期與累計值） */
  seen: Record<string, Seen>;
};

type Seen = {
  date: string;
  u: Tuple;
  hasCost?: boolean;
  native?: boolean;
  /** 原生成本低於高水位期間：[這段期間的最低值, 開始時間]；回到高水位或改基準後清掉 */
  low?: [number, number];
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isLow(v: unknown): v is [number, number] {
  return Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0);
}

function isTuple(v: unknown): v is Tuple {
  return Array.isArray(v) && v.length === 5 && v.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0);
}

/** token 四欄；任一欄位不合法就整筆略過。cost 缺漏／不合法回 null（未知） */
function toObs(a: AgentState): { tok: [number, number, number, number]; cost: number | null; native: boolean } | null {
  const u = a.usage;
  if (!u) return null;
  const tok: [number, number, number, number] = [u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheCreationTokens];
  if (!tok.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return null;
  const c = u.costUsd;
  const cost = typeof c === "number" && Number.isFinite(c) && c >= 0 ? c : null;
  return { tok, cost, native: cost !== null && u.costSource === "native" };
}

export class UsageLedger {
  private data: Ledger = { version: 1, days: {}, seen: {} };
  private dirty = false;

  constructor(private file: string | null = USAGE_FILE) {
    if (file) this.load(file);
  }

  private load(file: string): void {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Ledger> | null;
      if (!raw || typeof raw !== "object" || raw.version !== 1) return;
      const days: Ledger["days"] = {};
      for (const [date, agents] of Object.entries(raw.days ?? {})) {
        if (!DATE_RE.test(date) || !agents || typeof agents !== "object") continue;
        const m: Record<string, Tuple> = {};
        for (const [id, t] of Object.entries(agents)) if (isTuple(t)) m[id] = t;
        if (Object.keys(m).length > 0) days[date] = m;
      }
      const seen: Ledger["seen"] = {};
      for (const [id, s] of Object.entries(raw.seen ?? {})) {
        if (s && DATE_RE.test(s.date) && isTuple(s.u)) seen[id] = {
            date: s.date,
            u: s.u,
            hasCost: s.hasCost === true,
            ...(s.native === true ? { native: true } : {}),
            ...(s.native === true && isLow(s.low) ? { low: s.low } : {}),
          };
      }
      this.data = { version: 1, days, seen };
    } catch {
      // 讀不到或壞檔：從空帳本開始
    }
  }

  /** 觀察一批 agent 的目前累計用量。回傳是否有任何變動 */
  observe(agents: Iterable<AgentState>, now: number = Date.now()): boolean {
    const date = localDateKey(now);
    let changed = false;
    for (const a of agents) {
      const obs = toObs(a);
      if (!obs) continue;
      const prev = this.data.seen[a.id];
      const delta: Tuple = [0, 0, 0, 0, 0];
      // 新基準：token 用現值；cost 已知用現值，未知則沿用上次
      const base: Tuple = [...obs.tok, 0];
      let hasCost = false;
      let native = false;
      // 前後成本都已知、但來源不同：不能相減，只換基準
      const srcChanged = !!prev && obs.cost !== null && prev.hasCost === true && (prev.native === true) !== obs.native;
      // 前後都是原生成本：走高水位，值變小不算重啟
      const bothNative = !!prev && !srcChanged && obs.native && prev.hasCost === true && prev.native === true;
      // 是否為重啟：token 任一欄位變小，或估算成本（前後都已知且同來源）變小
      const tokenReset = !!prev && !obs.tok.every((v, i) => v >= prev.u[i]!);
      const costReset = !!prev && !srcChanged && !bothNative && obs.cost !== null && prev.hasCost === true && obs.cost < prev.u[4]!;
      const reset = tokenReset || costReset;
      let low: [number, number] | undefined;
      if (obs.cost !== null) {
        base[4] = obs.cost;
        hasCost = true;
        native = obs.native;
      } else if (prev && !reset) {
        base[4] = prev.u[4]!;
        hasCost = prev.hasCost === true;
        native = prev.native === true;
      }
      if (prev && !reset) {
        for (let i = 0; i < 4; i++) delta[i] = obs.tok[i]! - prev.u[i]!;
        if (bothNative && obs.cost! < prev.u[4]!) {
          // 低於高水位：不算成本、保留高水位；持續夠久才改用較低值當新基準
          const cur = obs.cost!;
          low = prev.low && prev.low[0] <= cur ? prev.low : [cur, now];
          if (now - low[1] >= NATIVE_REBASE_MS) low = undefined;
          else base[4] = prev.u[4]!;
        } else if (obs.cost !== null && prev.hasCost === true && !srcChanged) {
          // 成本只在「前後都已知」時才有增量
          delta[4] = obs.cost - prev.u[4]!;
        }
      }
      const sameLow = (prev?.low?.[0] === low?.[0] && prev?.low?.[1] === low?.[1]);
      if (!prev || prev.date !== date || prev.hasCost !== hasCost || (prev.native === true) !== native || !sameLow || prev.u.some((v, i) => v !== base[i])) {
        this.data.seen[a.id] = { date, u: base, hasCost, ...(native ? { native: true } : {}), ...(low ? { low } : {}) };
        changed = true;
      }
      if (delta.some((v) => v > 0)) {
        const day = (this.data.days[date] ??= {});
        const acc = (day[a.id] ??= [0, 0, 0, 0, 0]);
        for (let i = 0; i < 5; i++) acc[i]! += delta[i]!;
        changed = true;
      }
    }
    if (changed) this.dirty = true;
    return changed;
  }

  /** 該本地日期的用量；沒有任何紀錄回 undefined */
  dailyUsage(date: string): UsageNums | undefined {
    const day = this.data.days[date];
    if (!day) return undefined;
    const t: Tuple = [0, 0, 0, 0, 0];
    for (const v of Object.values(day)) for (let i = 0; i < 5; i++) t[i]! += v[i]!;
    return { inputTokens: t[0], outputTokens: t[1], cacheReadTokens: t[2], cacheCreationTokens: t[3], costUsd: t[4] };
  }

  /** 丟掉超過保留天數的日期與基準 */
  prune(now: number = Date.now()): void {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - USAGE_RETENTION_DAYS);
    const cutoff = localDateKey(d.getTime());
    for (const date of Object.keys(this.data.days)) if (date < cutoff) delete this.data.days[date];
    for (const [id, s] of Object.entries(this.data.seen)) if (s.date < cutoff) delete this.data.seen[id];
  }

  /** 有變動才寫；暫存檔＋rename 原子寫入，失敗只 warn */
  save(now: number = Date.now()): void {
    if (!this.file || !this.dirty) return;
    this.prune(now);
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data));
      renameSync(tmp, this.file);
      this.dirty = false;
    } catch (err) {
      console.warn("[usage] 寫入失敗:", err);
    }
  }
}

/** 啟動：觀察一次，之後每 intervalMs 觀察＋存檔（計時器 unref）。stop() 會再觀察、存檔一次 */
export function startUsageLedger(
  ledger: UsageLedger,
  getAgents: () => Iterable<AgentState>,
  intervalMs = 60_000,
): { stop(): void } {
  const tick = (): void => {
    ledger.observe(getAgents());
    ledger.save();
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return {
    stop: () => {
      clearInterval(timer);
      tick();
    },
  };
}
