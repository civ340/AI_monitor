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
 *   才以當下值為新高水位 —— 這段期間的花費會少算。
 *   改基準時記住被放棄的舊高水位（Seen.hw）：原本較高的 process 之後又回報時，只算超過舊高水位的部分；
 *   新 process 自己漲過舊高水位時，跨過的那一步同樣只算超過的部分（最多少算一步）。
 * - 已知限制：寫入沒有 process 身分（狀態列輸入沒有可用的 process 識別），帳本只能用數值大小推測是誰寫的。
 *   兩個 process 交替（含改基準後原本的 process 回來）不會重複算；但三個以上 process 輪流接手同一個 session、
 *   或改基準後又收到晚到的舊寫入時，仍可能把 process 之間的差額算成花費（多算）。
 *   兩個 process 持續交替時，數值較低的那個每次掉到高水位以下都不算、也一直等不到改基準，
 *   所以它的成長會一直少算（大約只算到一半）—— 這是高水位設計本來就有的限制，寧可少算、不重複算。
 * - 用量口徑版本（AgentUsage.basis）改變（例如開始把 subagent 的用量算進來）：累計值會一次跳動，
 *   這次 token 與成本增量都記 0，以現值為新基準（跟成本來源切換同理，只是連 token 一起）。
 * - monitor 沒開的期間花掉的用量，會在下次觀察時整筆算在「下次觀察那天」。
 *
 * 只存 agent id、數字、日期，以及 agent 的工作目錄（cwds，按專案加總用；history.jsonl 本來就存 cwd，不是新的資料種類）。
 * 不存任何對話或輸出文字。檔案壞掉就從空帳本開始，不會崩。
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
  /** agent id → 最後看到的工作目錄。只當後備：沒能歸到專案的用量（舊紀錄、當時沒有 cwd）才用它 */
  cwds?: Record<string, string>;
  /**
   * date → agent id → 工作目錄 → 這段用量。每筆增量記在「當下」的工作目錄，
   * session 同一天中途換專案時，換之前的用量仍算在原本的專案。
   * 各 cwd 加起來可能小於 days[date][id]（舊紀錄、當時沒有 cwd），差額由 projectUsage 用 cwds 補。
   */
  dayProj?: Record<string, Record<string, Record<string, Tuple>>>;
};

type Seen = {
  date: string;
  u: Tuple;
  hasCost?: boolean;
  native?: boolean;
  /** 用量口徑版本（AgentUsage.basis）；未填＝1 */
  b?: number;
  /** 原生成本低於高水位期間：[這段期間的最低值, 開始時間]；回到高水位或改基準後清掉 */
  low?: [number, number];
  /**
   * 改基準時被放棄的舊高水位（原生成本）。原本較高的 process 之後又回報時，值會一次跳回舊高水位以上：
   * 只算超過它的部分，不把兩個 process 的差額當成花費。第一次越過後清掉。
   */
  hw?: number;
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** cwd 長度上限；超過的不記（不會是正常路徑） */
const MAX_CWD_LENGTH = 1024;

function validCwd(v: unknown): v is string {
  // eslint-disable-next-line no-control-regex
  return typeof v === "string" && v.length > 0 && v.length <= MAX_CWD_LENGTH && !/[\u0000-\u001f]/.test(v);
}

/**
 * 專案分組用的 key：統一斜線、去掉結尾斜線；Windows 路徑（磁碟代號開頭）不分大小寫。
 * 同一個資料夾從不同工具回報（C:\x 與 c:/x/）才會歸成同一組。
 */
export function projectKey(cwd: string): string {
  let k = cwd.replace(/\\/g, "/");
  while (k.length > 1 && k.endsWith("/") && !/^[A-Za-z]:\/$/.test(k)) k = k.slice(0, -1);
  return /^[A-Za-z]:/.test(k) ? k.toLowerCase() : k;
}

/** 一個專案在某段日期內的用量；cwd 未知（舊紀錄、collector 沒給）時不帶 cwd */
export type ProjectUsageRow = { cwd?: string; sessions: number; usage: UsageNums };

function isLow(v: unknown): v is [number, number] {
  return Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0);
}

function isTuple(v: unknown): v is Tuple {
  return Array.isArray(v) && v.length === 5 && v.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0);
}

/** token 四欄；任一欄位不合法就整筆略過。cost 缺漏／不合法回 null（未知） */
function toObs(a: AgentState): { tok: [number, number, number, number]; cost: number | null; native: boolean; basis: number } | null {
  const u = a.usage;
  if (!u) return null;
  const tok: [number, number, number, number] = [u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheCreationTokens];
  if (!tok.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return null;
  const c = u.costUsd;
  const cost = typeof c === "number" && Number.isFinite(c) && c >= 0 ? c : null;
  const basis = typeof u.basis === "number" && Number.isInteger(u.basis) && u.basis > 1 ? u.basis : 1;
  return { tok, cost, native: cost !== null && u.costSource === "native", basis };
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
            ...(typeof s.b === "number" && Number.isInteger(s.b) && s.b > 1 ? { b: s.b } : {}),
            ...(s.native === true && isLow(s.low) ? { low: s.low } : {}),
            ...(s.native === true && typeof s.hw === "number" && Number.isFinite(s.hw) && s.hw >= 0 ? { hw: s.hw } : {}),
          };
      }
      const cwds: Record<string, string> = {};
      const rawCwds = (raw as { cwds?: unknown }).cwds;
      if (rawCwds && typeof rawCwds === "object" && !Array.isArray(rawCwds)) {
        for (const [id, c] of Object.entries(rawCwds as Record<string, unknown>)) if (validCwd(c)) cwds[id] = c;
      }
      const dayProj: NonNullable<Ledger["dayProj"]> = {};
      const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
      const rawProj = (raw as { dayProj?: unknown }).dayProj;
      if (isObj(rawProj)) {
        for (const [date, byId] of Object.entries(rawProj)) {
          if (!DATE_RE.test(date) || !isObj(byId) || !days[date]) continue;
          const outDay: Record<string, Record<string, Tuple>> = {};
          for (const [id, byCwd] of Object.entries(byId)) {
            if (!isObj(byCwd) || !days[date]![id]) continue;
            const outId: Record<string, Tuple> = {};
            for (const [cwd, t] of Object.entries(byCwd)) if (validCwd(cwd) && isTuple(t)) outId[cwd] = t;
            if (Object.keys(outId).length > 0) outDay[id] = outId;
          }
          if (Object.keys(outDay).length > 0) dayProj[date] = outDay;
        }
      }
      this.data = { version: 1, days, seen, cwds, dayProj };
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
      if (validCwd(a.cwd) && this.data.cwds?.[a.id] !== a.cwd) {
        (this.data.cwds ??= {})[a.id] = a.cwd;
        changed = true;
      }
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
      // 口徑版本變了：累計值的跳動不是用量，當成重設（只換基準）
      const basisChanged = !!prev && (prev.b ?? 1) !== obs.basis;
      const reset = tokenReset || costReset || basisChanged;
      let low: [number, number] | undefined;
      let hw: number | undefined;
      if (obs.cost !== null) {
        base[4] = obs.cost;
        hasCost = true;
        native = obs.native;
      } else if (prev && !reset) {
        base[4] = prev.u[4]!;
        hasCost = prev.hasCost === true;
        native = prev.native === true;
        hw = prev.hw;
      }
      if (prev && !reset) {
        for (let i = 0; i < 4; i++) delta[i] = obs.tok[i]! - prev.u[i]!;
        if (bothNative && obs.cost! < prev.u[4]!) {
          // 低於高水位：不算成本、保留高水位；持續夠久才改用較低值當新基準
          const cur = obs.cost!;
          low = prev.low && prev.low[0] <= cur ? prev.low : [cur, now];
          if (now - low[1] >= NATIVE_REBASE_MS) {
            // 改基準：記住被放棄的高水位（取歷來較高者），原本的 process 回來時才不會把差額算成花費
            low = undefined;
            hw = Math.max(prev.u[4]!, prev.hw ?? 0);
          } else {
            base[4] = prev.u[4]!;
            hw = prev.hw;
          }
        } else if (obs.cost !== null && prev.hasCost === true && !srcChanged) {
          // 成本只在「前後都已知」時才有增量
          if (bothNative && prev.hw !== undefined && obs.cost >= prev.hw) {
            // 第一次越過舊高水位：只算超過舊高水位的部分
            delta[4] = obs.cost - Math.max(prev.u[4]!, prev.hw);
          } else {
            delta[4] = obs.cost - prev.u[4]!;
            if (bothNative) hw = prev.hw;
          }
        }
      }
      const sameLow = (prev?.low?.[0] === low?.[0] && prev?.low?.[1] === low?.[1]);
      if (!native) hw = undefined;
      if (!prev || prev.date !== date || prev.hasCost !== hasCost || (prev.native === true) !== native || !sameLow || prev.hw !== hw || basisChanged || prev.u.some((v, i) => v !== base[i])) {
        this.data.seen[a.id] = { date, u: base, hasCost, ...(native ? { native: true } : {}), ...(low ? { low } : {}), ...(hw !== undefined ? { hw } : {}), ...(obs.basis > 1 ? { b: obs.basis } : {}) };
        changed = true;
      }
      if (delta.some((v) => v > 0)) {
        const day = (this.data.days[date] ??= {});
        const acc = (day[a.id] ??= [0, 0, 0, 0, 0]);
        for (let i = 0; i < 5; i++) acc[i]! += delta[i]!;
        // 這筆增量記在「當下」的專案：同一天換了專案，之前的用量不會被搬走
        if (validCwd(a.cwd)) {
          const byCwd = (((this.data.dayProj ??= {})[date] ??= {})[a.id] ??= {});
          const part = (byCwd[a.cwd] ??= [0, 0, 0, 0, 0]);
          for (let i = 0; i < 5; i++) part[i]! += delta[i]!;
        }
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

  /**
   * 這些本地日期內，依專案（cwd）加總的用量，成本高的排前面。
   * 每筆用量算在發生當下的工作目錄（dayProj）；歸不到的部分（舊紀錄、當時沒有 cwd）
   * 退回該 agent 最後看到的 cwd，再沒有就併進「不明」那一列（不帶 cwd）。
   * 同一個 agent 在同一個專案只算一個 session（換過專案的會在兩邊各算一個）。
   */
  projectUsage(dates: readonly string[]): ProjectUsageRow[] {
    const groups = new Map<string, { cwd?: string; ids: Set<string>; t: Tuple }>();
    const add = (cwd: string | undefined, id: string, v: readonly number[]): void => {
      const key = cwd === undefined ? "\u0000unknown" : projectKey(cwd);
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { ...(cwd !== undefined ? { cwd } : {}), ids: new Set(), t: [0, 0, 0, 0, 0] }));
      g.ids.add(id);
      for (let i = 0; i < 5; i++) g.t[i]! += v[i]!;
    };
    for (const date of dates) {
      const day = this.data.days[date];
      if (!day) continue;
      for (const [id, total] of Object.entries(day)) {
        const rest = [...total];
        for (const [cwd, part] of Object.entries(this.data.dayProj?.[date]?.[id] ?? {})) {
          add(cwd, id, part);
          for (let i = 0; i < 5; i++) rest[i] = rest[i]! - part[i]!;
        }
        // 浮點相減的殘渣（成本是小數）不算數，token 是整數不會有
        if (rest.some((v, i) => v > (i === 4 ? 1e-9 : 0))) add(this.data.cwds?.[id], id, rest.map((v) => Math.max(0, v)));
      }
    }
    const rows: ProjectUsageRow[] = [...groups.values()].map((g) => ({
      ...(g.cwd !== undefined ? { cwd: g.cwd } : {}),
      sessions: g.ids.size,
      usage: { inputTokens: g.t[0], outputTokens: g.t[1], cacheReadTokens: g.t[2], cacheCreationTokens: g.t[3], costUsd: g.t[4] },
    }));
    const tokens = (u: UsageNums): number => u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheCreationTokens;
    // 成本高的在前；同成本（例如都沒有成本的 Codex）再比 token；不明的那列永遠放最後
    return rows.sort((a, b) =>
      (a.cwd === undefined ? 1 : 0) - (b.cwd === undefined ? 1 : 0) || b.usage.costUsd - a.usage.costUsd || tokens(b.usage) - tokens(a.usage),
    );
  }

  /** 這些日期內有用量的 session（agent）數，去重 */
  sessionCount(dates: readonly string[]): number {
    const ids = new Set<string>();
    for (const date of dates) for (const id of Object.keys(this.data.days[date] ?? {})) ids.add(id);
    return ids.size;
  }

  /** 丟掉超過保留天數的日期與基準 */
  prune(now: number = Date.now()): void {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - USAGE_RETENTION_DAYS);
    const cutoff = localDateKey(d.getTime());
    for (const date of Object.keys(this.data.days)) if (date < cutoff) delete this.data.days[date];
    if (this.data.dayProj) for (const date of Object.keys(this.data.dayProj)) if (!this.data.days[date]) delete this.data.dayProj[date];
    for (const [id, s] of Object.entries(this.data.seen)) if (s.date < cutoff) delete this.data.seen[id];
    // cwd 對照只留還用得到的（基準還在、或某天還有它的用量）
    if (this.data.cwds) {
      const used = new Set(Object.keys(this.data.seen));
      for (const day of Object.values(this.data.days)) for (const id of Object.keys(day)) used.add(id);
      for (const id of Object.keys(this.data.cwds)) if (!used.has(id)) delete this.data.cwds[id];
    }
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
