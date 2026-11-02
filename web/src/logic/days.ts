/** 多日檢視（近 7／30 天）的純計算。 */
import type { DaySummary } from "@shared/types";

const H = 3_600_000;
const WEEKDAY = ["日", "一", "二", "三", "四", "五", "六"];

/** 小時數，一位小數：5_400_000 → "1.5h"；0 → "0h" */
export function fmtHours(ms: number | undefined): string {
  const v = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 0;
  if (v === 0) return "0h";
  const h = v / H;
  return `${h < 0.05 ? "<0.1" : h.toFixed(1)}h`;
}

/** "2026-10-12" → "10/12" */
export function shortDate(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
}

/** 由 DaySummary.since（本地 00:00）取星期幾 */
export function weekdayLabel(since: number): string {
  return WEEKDAY[new Date(since).getDay()] ?? "";
}

/** 圖表 y 軸上限（小時）：往上取到好讀的整數刻度，至少 1 */
export function niceMaxHours(days: readonly DaySummary[]): number {
  let max = 0;
  for (const d of days) max = Math.max(max, (d.workingMs + d.waitingMs) / H);
  if (max <= 1) return 1;
  const steps = [2, 4, 6, 8, 12, 16, 24, 48, 72, 120, 240];
  for (const s of steps) if (max <= s) return s;
  return Math.ceil(max / 24) * 24;
}

export type BarGeom = { workPct: number; waitPct: number };

/** 單日堆疊柱占軸高的百分比（0–100） */
export function barGeom(d: DaySummary, maxHours: number): BarGeom {
  const cap = maxHours * H;
  const clamp = (v: number): number => Math.min(100, Math.max(0, (v / cap) * 100));
  const work = clamp(d.workingMs);
  const total = clamp(d.workingMs + d.waitingMs);
  return { workPct: work, waitPct: Math.max(0, total - work) };
}

export type DaysTotals = { workingMs: number; waitingMs: number; subCount: number; costUsd: number; activeDays: number };

export function daysTotals(days: readonly DaySummary[]): DaysTotals {
  const t: DaysTotals = { workingMs: 0, waitingMs: 0, subCount: 0, costUsd: 0, activeDays: 0 };
  for (const d of days) {
    t.workingMs += d.workingMs;
    t.waitingMs += d.waitingMs;
    t.subCount += d.subagents.count;
    t.costUsd += d.usage.costUsd;
    if (d.workingMs + d.waitingMs > 0) t.activeDays++;
  }
  return t;
}

/** x 軸標籤要不要顯示（30 天時每 5 天一個，7 天全顯示；最後一天一定顯示） */
export function showAxisLabel(index: number, total: number): boolean {
  if (total <= 10) return true;
  return index === total - 1 || (total - 1 - index) % 5 === 0;
}
