import { describe, it, expect } from "vitest";
import type { DaySummary, TodaySummary } from "@shared/types";
import { fmtChange, inProgressDay, weeklyCost } from "../web/src/logic/weekly";
import { buildReport } from "../web/src/logic/report";

// Golden rows: pasted unchanged from specs/SPEC-weekly-cost-report.golden.json (hm spec_machine export-golden).
type DayRow = [string, number];

const AC_001_ROWS: { input: { days: DayRow[] }; expected: [string, number, boolean, number][] }[] = [
  { input: { days: [["2026-11-30", 1], ["2026-12-01", 1], ["2026-12-02", 1], ["2026-12-03", 1], ["2026-12-04", 1], ["2026-12-05", 1], ["2026-12-06", 1]] }, expected: [["2026-11-30", 7, false, 7]] },
  { input: { days: [["2026-12-04", 1], ["2026-12-05", 2], ["2026-12-06", 3], ["2026-12-07", 4], ["2026-12-08", 5], ["2026-12-09", 6]] }, expected: [["2026-11-30", 3, true, 6], ["2026-12-07", 3, true, 15]] },
  { input: { days: [] }, expected: [] },
  { input: { days: [["2026-12-07", 0]] }, expected: [["2026-12-07", 1, true, 0]] },
  { input: { days: [["2026-12-27", 2], ["2026-12-28", 3]] }, expected: [["2026-12-21", 1, true, 2], ["2026-12-28", 1, true, 3]] },
];

const AC_002_ROWS: { input: { days: DayRow[] }; expected: [number | null, number | null][] }[] = [
  { input: { days: [["2026-11-30", 1], ["2026-12-01", 1], ["2026-12-02", 1], ["2026-12-03", 1], ["2026-12-04", 1], ["2026-12-05", 1], ["2026-12-06", 1], ["2026-12-07", 2], ["2026-12-08", 2], ["2026-12-09", 2]] }, expected: [[null, null], [1, 100]] },
  { input: { days: [["2026-11-30", 0], ["2026-12-01", 0], ["2026-12-02", 0], ["2026-12-03", 0], ["2026-12-04", 0], ["2026-12-05", 0], ["2026-12-06", 0], ["2026-12-07", 3]] }, expected: [[null, null], [3, null]] },
  { input: { days: [["2026-11-30", 2], ["2026-12-01", 2], ["2026-12-02", 2], ["2026-12-03", 2], ["2026-12-04", 2], ["2026-12-05", 2], ["2026-12-06", 2], ["2026-12-07", 1], ["2026-12-08", 0]] }, expected: [[null, null], [-1.5, -75]] },
  { input: { days: [["2026-11-30", 3], ["2026-12-01", 3], ["2026-12-02", 3], ["2026-12-03", 3], ["2026-12-04", 3], ["2026-12-05", 3], ["2026-12-06", 3], ["2026-12-07", 4]] }, expected: [[null, null], [1, 33]] },
];

const AC_003_ROWS: { input: { days: DayRow[] }; expected: (number | null)[] }[] = [
  { input: { days: [["2026-12-07", 0], ["2026-12-08", 3], ["2026-12-09", 6]] }, expected: [4.5] },
  { input: { days: [["2026-12-07", 0], ["2026-12-08", 0]] }, expected: [null] },
  { input: { days: [["2026-12-07", 2]] }, expected: [2] },
];

const AC_004_ROWS: { input: { budget: number | null; days: DayRow[] }; expected: [number | null, string | null][] }[] = [
  { input: { budget: 2, days: [["2026-11-30", 1], ["2026-12-01", 1], ["2026-12-02", 1], ["2026-12-03", 1], ["2026-12-04", 1], ["2026-12-05", 1], ["2026-12-06", 1]] }, expected: [[14, "ok"]] },
  { input: { budget: 2.5, days: [["2026-12-07", 2], ["2026-12-08", 2], ["2026-12-09", 2]] }, expected: [[7.5, "warn"]] },
  { input: { budget: 4, days: [["2026-12-07", 5], ["2026-12-08", 5]] }, expected: [[8, "over"]] },
  { input: { budget: null, days: [["2026-12-07", 5]] }, expected: [[null, null]] },
];

const AC_005_ROWS: { input: { daysCount: number }; expected: boolean }[] = [
  { input: { daysCount: 0 }, expected: false },
  { input: { daysCount: 7 }, expected: false },
  { input: { daysCount: 8 }, expected: true },
  { input: { daysCount: 30 }, expected: true },
];

const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 };

function day(date: string, costUsd: number): DaySummary {
  return {
    date,
    since: new Date(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))).getTime(),
    workingMs: 0,
    waitingMs: 0,
    subagents: { count: 0, totalMs: 0 },
    usage: { ...ZERO_USAGE, costUsd },
  };
}

const toDays = (rows: DayRow[]): DaySummary[] => rows.map(([date, cost]) => day(date, cost));

describe("weeklyCost", () => {
  it.each(AC_001_ROWS.map((r, i) => [`AC-001-${i}`, r] as const))("test_ac_001_week_grouping %s", (_id, row) => {
    const weeks = weeklyCost(toDays(row.input.days), null);
    expect(weeks.map((w) => [w.weekStart, w.days, w.partial, w.costUsd])).toEqual(row.expected);
  });

  it.each(AC_002_ROWS.map((r, i) => [`AC-002-${i}`, r] as const))("test_ac_002_week_over_week %s", (_id, row) => {
    const weeks = weeklyCost(toDays(row.input.days), null);
    expect(weeks.map((w) => (w.change ? [w.change.perDayUsd, w.change.pct] : [null, null]))).toEqual(row.expected);
  });

  it.each(AC_003_ROWS.map((r, i) => [`AC-003-${i}`, r] as const))("test_ac_003_avg_active_day %s", (_id, row) => {
    const weeks = weeklyCost(toDays(row.input.days), null);
    expect(weeks.map((w) => w.avgPerActiveDay)).toEqual(row.expected);
  });

  it.each(AC_004_ROWS.map((r, i) => [`AC-004-${i}`, r] as const))("test_ac_004_weekly_budget %s", (_id, row) => {
    const weeks = weeklyCost(toDays(row.input.days), row.input.budget);
    expect(weeks.map((w) => [w.budgetUsd, w.level])).toEqual(row.expected);
  });
});

describe("buildReport weekly section", () => {
  const summary: TodaySummary = {
    since: new Date(2026, 11, 9).getTime(),
    agents: [],
    subagents: { count: 0, totalMs: 0, byType: {} },
    usage: ZERO_USAGE,
  };

  /** N consecutive days ending 2026-12-09 */
  function lastDays(n: number): DaySummary[] {
    const out: DaySummary[] = [];
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(2026, 11, 9 - i));
      out.push(day(d.toISOString().slice(0, 10), 1));
    }
    return out;
  }

  it.each(AC_005_ROWS.map((r, i) => [`AC-005-${i}`, r] as const))("test_ac_005_report_weekly_section %s", (_id, row) => {
    const days = row.input.daysCount === 0 ? undefined : lastDays(row.input.daysCount);
    const md = buildReport({ summary, days });
    expect(md.includes("## 每週成本")).toBe(row.expected);
  });
});

// Review follow-ups (not AC tests): formatting and malformed input.
describe("weekly formatting and hardening", () => {
  it("fmtChange formats signs, percent and null percent", () => {
    expect(fmtChange(null)).toBe("—");
    expect(fmtChange({ perDayUsd: -1.5, pct: -75 })).toBe("−$1.50/天（−75%）");
    expect(fmtChange({ perDayUsd: 1, pct: 33 })).toBe("+$1.00/天（+33%）");
    expect(fmtChange({ perDayUsd: 0, pct: 0 })).toBe("±$0.00/天（±0%）");
    expect(fmtChange({ perDayUsd: 3, pct: null })).toBe("+$3.00/天（—）");
  });

  it("weeklyCost skips malformed dates instead of throwing", () => {
    const bad = { ...day("2026-12-07", 1), date: "not-a-date" };
    const weeks = weeklyCost([bad, day("2026-12-08", 2)], null);
    expect(weeks.map((w) => [w.weekStart, w.days, w.costUsd])).toEqual([["2026-12-07", 1, 2]]);
  });
});

// Ship-review follow-ups: float noise and the in-progress day.
describe("weekly change edge cases", () => {
  it("float noise between equal weeks is not shown as an increase or a drop", () => {
    // prev avg = (0.1 + 0.2) / 1 = 0.30000000000000004; current avg = 0.3
    const weeks = weeklyCost([day("2026-12-06", 0.1 + 0.2), day("2026-12-07", 0.3)], null);
    expect(weeks[1]!.change).toEqual({ perDayUsd: 0, pct: 0 });
    expect(fmtChange(weeks[1]!.change)).toBe("±$0.00/天（±0%）");
  });

  it("percent agrees with the cent-rounded dollar change", () => {
    // prev avg 0.01/day, current 0.014/day: dollar change rounds to 0, so percent must be 0 too
    const weeks = weeklyCost([day("2026-12-06", 0.01), day("2026-12-07", 0.014)], null);
    expect(weeks[1]!.change).toEqual({ perDayUsd: 0, pct: 0 });
  });

  it("today (still in progress) is left out of the week-over-week comparison", () => {
    const prev = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"].map((d) => day(d, 10));
    // Monday morning: only today in the current week
    const mon = weeklyCost([...prev, day("2026-12-07", 0.8)], null, "2026-12-07");
    expect(mon[1]!.change).toBeNull();
    expect(mon[1]!.costUsd).toBe(0.8);
    // Wednesday: Mon+Tue complete (avg 12), today excluded
    const wed = weeklyCost([...prev, day("2026-12-07", 12), day("2026-12-08", 12), day("2026-12-09", 1)], null, "2026-12-09");
    expect(wed[1]!.change).toEqual({ perDayUsd: 2, pct: 20 });
    expect(wed[1]!.costUsd).toBe(25);
  });
});

// Second ship review: symmetric rounding and a stale fetch after midnight.
describe("weekly rounding symmetry and in-progress day", () => {
  it("a half-cent drop rounds away from zero, same as a half-cent rise", () => {
    const drop = weeklyCost([day("2026-12-06", 0.005), day("2026-12-07", 0)], null);
    expect(drop[1]!.change).toEqual({ perDayUsd: -0.01, pct: -100 });
    const rise = weeklyCost([day("2026-12-06", 0), day("2026-12-07", 0.005)], null);
    expect(rise[1]!.change).toEqual({ perDayUsd: 0.01, pct: null });
  });

  it("inProgressDay: today when the data has it, else the newest day of a stale fetch", () => {
    const data = [day("2026-12-08", 1), day("2026-12-09", 2)];
    expect(inProgressDay(data, "2026-12-09")).toBe("2026-12-09");
    expect(inProgressDay(data, "2026-12-10")).toBe("2026-12-09");
    expect(inProgressDay([], "2026-12-10")).toBe("2026-12-10");
  });
});
