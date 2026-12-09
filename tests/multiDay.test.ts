import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentState, DaySummary, HistoryEvent, TodaySummary } from "@shared/types.js";
import { computeDays, computeDaySummary, dayStartOffset, localDateKey, parseDays, serverStartEvent } from "@server/history.js";
import { UsageLedger, USAGE_RETENTION_DAYS } from "@server/usageLedger.js";
import { buildReport, reportFilename } from "../web/src/logic/report";
import { barGeom, daysTotals, fmtHours, niceMaxHours, showAxisLabel } from "../web/src/logic/days";
import { todayUsage } from "../web/src/logic/budget";

const H = 3_600_000;
const D1 = new Date("2026-10-05T00:00:00").getTime();
const D2 = new Date("2026-10-06T00:00:00").getTime();
const D3 = new Date("2026-10-07T00:00:00").getTime();

const ev = (over: Partial<HistoryEvent> & Pick<HistoryEvent, "ts" | "from" | "to">): HistoryEvent => ({
  id: "claude:a",
  name: "Claude Code",
  kind: "resident",
  ...over,
});

const ZERO = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 };

describe("computeDaySummary", () => {
  it("跨午夜的 working 段落依日切開", () => {
    const events = [ev({ ts: D1 + 22 * H, from: null, to: "working" }), ev({ ts: D2 + 2 * H, from: "working", to: "idle" })];
    const now = D3 + H;
    const d1 = computeDaySummary(events, D1, D2, now);
    const d2 = computeDaySummary(events, D2, D3, now);
    expect(d1.workingMs).toBe(2 * H);
    expect(d2.workingMs).toBe(2 * H);
    expect(d1.date).toBe("2026-10-05");
  });

  it("開著的段落結束在 min(dayEnd, now)", () => {
    const events = [ev({ ts: D1 + H, from: null, to: "working" })];
    expect(computeDaySummary(events, D1, D2, D1 + 3 * H).workingMs).toBe(2 * H);
    expect(computeDaySummary(events, D1, D2, D3).workingMs).toBe(23 * H);
  });

  it("未來的日子是空的", () => {
    const s = computeDaySummary([], D3, D3 + 24 * H, D1);
    expect(s.workingMs).toBe(0);
    expect(s.subagents.count).toBe(0);
  });

  it("空的日子全是 0", () => {
    const s = computeDaySummary([], D1, D2, D3);
    expect([s.workingMs, s.waitingMs, s.subagents.count, s.usage.costUsd]).toEqual([0, 0, 0, 0]);
  });

  it("窗口內的 server-start 標記：沿用心跳結束開著的段落", () => {
    const events = [ev({ ts: D1 + H, from: null, to: "working" }), serverStartEvent(D1 + 5 * H, D1 + 2 * H)];
    expect(computeDaySummary(events, D1, D2, D3).workingMs).toBe(H);
  });

  it("窗口之後的第一筆 server-start 標記也會結清前一天開著的段落", () => {
    const events = [ev({ ts: D1 + 20 * H, from: null, to: "working" }), serverStartEvent(D2 + 3 * H, D1 + 22 * H)];
    expect(computeDaySummary(events, D1, D2, D3).workingMs).toBe(2 * H);
  });

  it("subagent 計數與時間", () => {
    const events = [
      ev({ id: "claude:s1", name: "explore", kind: "transient", ts: D1 + H, from: null, to: "working" }),
      ev({ id: "claude:s1", name: "explore", kind: "transient", ts: D1 + 2 * H, from: "working", to: null }),
    ];
    const s = computeDaySummary(events, D1, D2, D3);
    expect(s.subagents).toEqual({ count: 1, totalMs: H });
    expect(computeDaySummary(events, D2, D3, D3).subagents.count).toBe(0);
  });
});

describe("computeDays", () => {
  it("每天一筆、舊到新、包含空的日子", () => {
    const now = D3 + 5 * H;
    const out = computeDays([ev({ ts: D2 + H, from: null, to: "working" }), ev({ ts: D2 + 2 * H, from: "working", to: "idle" })], 3, now);
    expect(out.map((d) => d.date)).toEqual(["2026-10-05", "2026-10-06", "2026-10-07"]);
    expect(out.map((d) => d.workingMs)).toEqual([0, H, 0]);
  });

  it("用量由 usageFor 提供", () => {
    const out = computeDays([], 2, D3 + H, (date) => (date === "2026-10-07" ? { ...ZERO, costUsd: 5 } : undefined));
    expect(out[1]!.usage.costUsd).toBe(5);
    expect(out[0]!.usage.costUsd).toBe(0);
  });

  it("dayStartOffset 用日曆日步進", () => {
    expect(dayStartOffset(D3 + 5 * H, -2)).toBe(D1);
    expect(localDateKey(dayStartOffset(D3 + 5 * H, -1))).toBe("2026-10-06");
  });
});

describe("parseDays", () => {
  it("預設 7；1..30 的整數字串合法", () => {
    expect(parseDays(undefined)).toBe(7);
    expect(parseDays("1")).toBe(1);
    expect(parseDays("30")).toBe(30);
  });
  it.each(["0", "31", "-1", "1.5", "abc", "", "7;", "1e1", " 7", "0007x", "9999"])("拒絕 %j", (v) => {
    expect(parseDays(v)).toBeNull();
  });
  it("拒絕非字串（重複參數）", () => {
    expect(parseDays(["7", "8"])).toBeNull();
    expect(parseDays({})).toBeNull();
  });
});

describe("UsageLedger", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const ag = (id: string, input: number, cost: number | undefined): AgentState => ({
    id,
    kind: "resident",
    name: "n",
    state: "idle",
    tasks: [],
    updatedAt: 0,
    usage: { inputTokens: input, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, ...(cost === undefined ? {} : { costUsd: cost }) },
  });

  it("口徑版本變了（例如開始算 subagent）：這次的跳動不算用量，只換基準；之後照常累加；存檔重載後仍記得版本", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-basis-"));
    const file = join(dir, "u.json");
    const withBasis = (a: AgentState, basis: number): AgentState => ({ ...a, usage: { ...a.usage!, basis } });
    const l = new UsageLedger(file);
    l.observe([ag("a", 1000, 5)], D1 + H);
    l.observe([ag("a", 1100, 6)], D1 + 2 * H);
    l.observe([withBasis(ag("a", 9000, 40), 2)], D1 + 3 * H);
    expect(l.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 100, costUsd: 1 });
    l.observe([withBasis(ag("a", 9200, 41), 2)], D1 + 4 * H);
    expect(l.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 300, costUsd: 2 });
    l.save(D1 + 4 * H);
    const again = new UsageLedger(file);
    again.observe([withBasis(ag("a", 9300, 42), 2)], D1 + 5 * H);
    expect(again.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 400, costUsd: 3 });
  });

  it("第一次觀察只當基準，不算增量；之後累加", () => {
    const l = new UsageLedger(null);
    l.observe([ag("a", 1000, 5)], D1 + H);
    expect(l.dailyUsage("2026-10-05")).toBeUndefined();
    l.observe([ag("a", 1500, 6)], D1 + 2 * H);
    l.observe([ag("a", 1600, 6.5)], D1 + 3 * H);
    expect(l.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 600, costUsd: 1.5 });
  });

  it("跨日：昨天最後的值是今天的基準", () => {
    const l = new UsageLedger(null);
    l.observe([ag("a", 1000, 5)], D1 + H);
    l.observe([ag("a", 1200, 5.5)], D1 + 23 * H);
    l.observe([ag("a", 1700, 7)], D2 + H);
    expect(l.dailyUsage("2026-10-05")?.costUsd).toBeCloseTo(0.5);
    expect(l.dailyUsage("2026-10-06")?.costUsd).toBeCloseTo(1.5);
  });

  it("多個 agent 加總；沒有 usage 的略過", () => {
    const l = new UsageLedger(null);
    const noUsage: AgentState = { id: "c", kind: "resident", name: "n", state: "idle", tasks: [], updatedAt: 0 };
    l.observe([ag("a", 0, 0), ag("b", 100, 1), noUsage], D1);
    l.observe([ag("a", 10, 1), ag("b", 200, 3), noUsage], D1 + H);
    expect(l.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 110, costUsd: 3 });
  });

  it("累計值變小視為重啟：增量 0、新基準，永不為負", () => {
    const l = new UsageLedger(null);
    l.observe([ag("a", 5000, 10)], D1);
    l.observe([ag("a", 100, 0.2)], D1 + H);
    expect(l.dailyUsage("2026-10-05")).toBeUndefined();
    l.observe([ag("a", 300, 0.5)], D1 + 2 * H);
    expect(l.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 200 });
    expect(l.dailyUsage("2026-10-05")!.costUsd).toBeCloseTo(0.3);
  });

  it("成本暫時缺漏不當成 0：2.6 → 缺 → 2.7 只算 0.1", () => {
    const l = new UsageLedger(null);
    l.observe([ag("a", 100, 2.6)], D1);
    l.observe([ag("a", 100, undefined)], D1 + H);
    l.observe([ag("a", 100, 2.7)], D1 + 2 * H);
    expect(l.dailyUsage("2026-10-05")!.costUsd).toBeCloseTo(0.1);
  });

  it("成本之後才第一次出現：只當基準，不算增量", () => {
    const l = new UsageLedger(null);
    l.observe([ag("a", 100, undefined)], D1);
    l.observe([ag("a", 200, 4)], D1 + H);
    expect(l.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 100, costUsd: 0 });
    l.observe([ag("a", 300, 4.5)], D1 + 2 * H);
    expect(l.dailyUsage("2026-10-05")!.costUsd).toBeCloseTo(0.5);
  });

  it("成本真的變小才重設基準（重啟），之後照常累加", () => {
    const l = new UsageLedger(null);
    l.observe([ag("a", 5000, 10)], D1);
    l.observe([ag("a", 100, 0.2)], D1 + H);
    l.observe([ag("a", 100, undefined)], D1 + 2 * H);
    l.observe([ag("a", 200, 0.5)], D1 + 3 * H);
    expect(l.dailyUsage("2026-10-05")!.costUsd).toBeCloseTo(0.3);
  });

  it("token 變小的重啟同時重設成本基準：不拿兩個 session 的成本相減", () => {
    const l = new UsageLedger(null);
    l.observe([ag("a", 100_000, 0.5)], D1);
    l.observe([ag("a", 20_000, 0.6)], D1 + H);
    expect(l.dailyUsage("2026-10-05")).toBeUndefined();
    l.observe([ag("a", 30_000, 0.7)], D1 + 2 * H);
    expect(l.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 10_000 });
    expect(l.dailyUsage("2026-10-05")!.costUsd).toBeCloseTo(0.1);
  });

  it("token 變小且成本未知：成本基準歸零為未知，之後成本第一次出現只當基準", () => {
    const l = new UsageLedger(null);
    l.observe([ag("a", 100_000, 5)], D1);
    l.observe([ag("a", 20_000, undefined)], D1 + H);
    l.observe([ag("a", 30_000, 0.4)], D1 + 2 * H);
    expect(l.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 10_000, costUsd: 0 });
  });

  it("成本變小但 token 變大：視為重啟，token 也不算增量（寧可少算）", () => {
    const l = new UsageLedger(null);
    l.observe([ag("a", 1000, 5)], D1);
    l.observe([ag("a", 9000, 0.2)], D1 + H);
    expect(l.dailyUsage("2026-10-05")).toBeUndefined();
    l.observe([ag("a", 9500, 0.3)], D1 + 2 * H);
    expect(l.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 500 });
    expect(l.dailyUsage("2026-10-05")!.costUsd).toBeCloseTo(0.1);
  });

  it("寫檔後可讀回；損毀檔從空開始不崩", async () => {
    dir = await mkdtemp(join(tmpdir(), "ledger-"));
    const file = join(dir, "u.json");
    const l = new UsageLedger(file);
    l.observe([ag("a", 10, 1)], D1);
    l.observe([ag("a", 40, 2)], D1 + H);
    l.save(D1 + H);
    const text = await readFile(file, "utf8");
    expect(text).not.toMatch(/prompt|detail/);
    expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false);
    const again = new UsageLedger(file);
    expect(again.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 30 });
    again.observe([ag("a", 50, 2.5)], D1 + 2 * H);
    expect(again.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 40 });

    const bads = [
      "{not json",
      "null",
      JSON.stringify({ version: 2 }),
      JSON.stringify({ version: 1, days: { x: 1, "2026-10-05": { a: [1, 2] } }, seen: { a: { date: "bad", u: [1] } } }),
    ];
    for (const bad of bads) {
      await writeFile(file, bad);
      const c = new UsageLedger(file);
      expect(c.dailyUsage("2026-10-05")).toBeUndefined();
      expect(() => c.observe([ag("a", 1, 1)], D1)).not.toThrow();
    }
  });

  it("保留天數：更舊的日期與基準被丟掉", async () => {
    dir = await mkdtemp(join(tmpdir(), "ledger-"));
    const file = join(dir, "u.json");
    const l = new UsageLedger(file);
    l.observe([ag("old", 1, 1)], D1);
    l.observe([ag("old", 2, 2)], D1 + H);
    const later = dayStartOffset(D1, USAGE_RETENTION_DAYS + 2);
    l.observe([ag("new", 1, 1)], later);
    l.observe([ag("new", 5, 3)], later + H);
    l.save(later + 2 * H);
    const again = new UsageLedger(file);
    expect(again.dailyUsage("2026-10-05")).toBeUndefined();
    expect(again.dailyUsage(localDateKey(later))).toMatchObject({ inputTokens: 4 });
    // 被丟掉的基準：old 再出現只是新基準，不會算出巨大增量
    again.observe([ag("old", 999, 99)], later + 3 * H);
    expect(again.dailyUsage(localDateKey(later))).toMatchObject({ inputTokens: 4 });
  });
});

describe("report markdown", () => {
  const summary: TodaySummary = {
    since: D1,
    agents: [
      { id: "a", name: "Claude Code", kind: "resident", cwd: "C:\\lab\\AI_monitor", workingMs: 2 * H, waitingMs: 30 * 60_000, firstSeen: D1, lastSeen: D1 },
      { id: "b", name: "Codex | x", kind: "resident", workingMs: 0, waitingMs: 0, firstSeen: D1, lastSeen: D1 },
    ],
    subagents: { count: 2, totalMs: 10 * 60_000, byType: { explore: { count: 2, totalMs: 10 * 60_000 } } },
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheCreationTokens: 1, costUsd: 99 },
    usageToday: { inputTokens: 1500, outputTokens: 2_000_000, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 4.5 },
  };

  it("包含日期、專案、工時、subagent、估算成本與預算", () => {
    const md = buildReport({ summary, budget: 5 });
    expect(md).toContain("2026-10-05");
    expect(md).toContain("| Claude Code | AI_monitor | 2 小時 0 分 | 30 分 |");
    expect(md).toContain("Codex \\| x");
    expect(md).toContain("explore | 2 | 10 分");
    expect(md).toContain("$4.50");
    expect(md).toContain("估算");
    expect(md).toContain("已用 90%");
    expect(md).toContain("接近上限");
    expect(md).not.toContain("$99");
  });

  it("沒設預算就沒有預算行；沒有 usageToday 退回 usage", () => {
    const { usageToday: _u, ...rest } = summary;
    const md = buildReport({ summary: rest });
    expect(md).not.toContain("每日預算");
    expect(md).toContain("$99.00");
    expect(md).toContain("近似值");
  });

  it("附逐日表格", () => {
    const days: DaySummary[] = [
      { date: "2026-10-05", since: D1, workingMs: 3 * H, waitingMs: H / 2, subagents: { count: 4, totalMs: 0 }, usage: { ...ZERO, costUsd: 1.2 } },
    ];
    const md = buildReport({ summary, days });
    expect(md).toContain("## 近 1 天");
    expect(md).toContain("3.0h");
    expect(md).toContain("$1.20");
  });

  it("檔名", () => {
    expect(reportFilename(summary)).toBe("ai-monitor-2026-10-05.md");
  });

  it("空資料不崩", () => {
    const md = buildReport({ summary: { since: D1, agents: [], subagents: { count: 0, totalMs: 0, byType: {} }, usage: ZERO } });
    expect(md).toContain("沒有常駐 agent");
  });
});

describe("days 純計算", () => {
  const d = (w: number, wt: number, cost = 0, sub = 0): DaySummary => ({
    date: "2026-10-05",
    since: D1,
    workingMs: w,
    waitingMs: wt,
    subagents: { count: sub, totalMs: 0 },
    usage: { ...ZERO, costUsd: cost },
  });
  it("fmtHours", () => {
    expect(fmtHours(0)).toBe("0h");
    expect(fmtHours(5_400_000)).toBe("1.5h");
    expect(fmtHours(60_000)).toBe("<0.1h");
    expect(fmtHours(NaN)).toBe("0h");
  });
  it("刻度與柱高", () => {
    expect(niceMaxHours([])).toBe(1);
    expect(niceMaxHours([d(3 * H, H)])).toBe(4);
    expect(niceMaxHours([d(30 * H, 0)])).toBe(48);
    const g = barGeom(d(H, H), 4);
    expect(g.workPct).toBeCloseTo(25);
    expect(g.waitPct).toBeCloseTo(25);
  });
  it("合計與軸標籤", () => {
    expect(daysTotals([d(H, 0, 1, 2), d(0, 0), d(H, H, 2, 1)])).toEqual({ workingMs: 2 * H, waitingMs: H, subCount: 3, costUsd: 3, activeDays: 2 });
    expect(showAxisLabel(3, 7)).toBe(true);
    expect([0, 1, 29].map((i) => showAxisLabel(i, 30))).toEqual([false, false, true]);
  });
  it("todayUsage 優先 usageToday", () => {
    expect(todayUsage({ usage: 1, usageToday: 2 })).toBe(2);
    expect(todayUsage({ usage: 1 })).toBe(1);
    expect(todayUsage(null)).toBeUndefined();
  });
});
