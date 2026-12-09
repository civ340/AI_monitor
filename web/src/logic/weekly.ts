/**
 * 逐日資料 → 每週（週一～週日）成本。純函式，只用 /api/summary/days 已有的欄位。
 * 星期由 date 字串（YYYY-MM-DD）以 UTC 解析決定，時區／日光節約不會把某天歸錯週。
 */
import type { DaySummary } from "@shared/types";
import { budgetLevel, type BudgetLevel } from "./budget";
import { shortDate } from "./days";

export type WeekRow = {
  /** 該週週一 YYYY-MM-DD */
  weekStart: string;
  /** 該週週日 YYYY-MM-DD */
  weekEnd: string;
  /** 範圍內涵蓋的天數 */
  days: number;
  /** 涵蓋不到 7 天（範圍邊緣的週、進行中的本週） */
  partial: boolean;
  costUsd: number;
  /** 成本 ÷ 有花費的天數；沒有任何一天有花費時為 null */
  avgPerActiveDay: number | null;
  /** 與上一週比較（以「每涵蓋天平均」比，部分週也公平）；第一週為 null */
  change: { perDayUsd: number; pct: number | null } | null;
  /** 每日預算 × 涵蓋天數；沒設預算為 null */
  budgetUsd: number | null;
  level: BudgetLevel | null;
};

const DAY_MS = 86_400_000;

function utcMs(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 該日所屬週的週一 */
export function mondayOf(date: string): string {
  const ms = utcMs(date);
  const offset = (new Date(ms).getUTCDay() + 6) % 7; // 週一＝0 … 週日＝6
  return isoDate(ms - offset * DAY_MS);
}

/** 逐日資料（舊→新）→ 週列（舊→新） */
export function weeklyCost(days: readonly DaySummary[], dailyBudget: number | null): WeekRow[] {
  const groups = new Map<string, { days: number; cost: number; active: number }>();
  for (const d of days) {
    // 壞掉的日期字串會讓 toISOString 丟例外、整個畫面掛掉：直接略過
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date) || Number.isNaN(utcMs(d.date))) continue;
    const key = mondayOf(d.date);
    const cost = Number.isFinite(d.usage.costUsd) ? d.usage.costUsd : 0;
    const g = groups.get(key) ?? { days: 0, cost: 0, active: 0 };
    g.days += 1;
    g.cost += cost;
    if (cost > 0) g.active += 1;
    groups.set(key, g);
  }

  const rows: WeekRow[] = [];
  let prevAvg: number | null = null;
  for (const weekStart of [...groups.keys()].sort()) {
    const g = groups.get(weekStart)!;
    const avg = g.cost / g.days;
    let change: WeekRow["change"] = null;
    if (prevAvg !== null) {
      const perDayUsd = avg - prevAvg;
      change = { perDayUsd, pct: prevAvg > 0 ? Math.round((perDayUsd / prevAvg) * 100) : null };
    }
    const budgetUsd = dailyBudget === null ? null : dailyBudget * g.days;
    rows.push({
      weekStart,
      weekEnd: isoDate(utcMs(weekStart) + 6 * DAY_MS),
      days: g.days,
      partial: g.days < 7,
      costUsd: g.cost,
      avgPerActiveDay: g.active > 0 ? g.cost / g.active : null,
      change,
      budgetUsd,
      level: budgetUsd === null ? null : budgetLevel(g.cost, budgetUsd),
    });
    prevAvg = avg;
  }
  return rows;
}

/** "11/30–12/6"，部分週附上涵蓋天數 */
export function weekLabel(w: WeekRow): string {
  const range = `${shortDate(w.weekStart)}–${shortDate(w.weekEnd)}`;
  return w.partial ? `${range}（${w.days} 天）` : range;
}

/** 每天平均的變化："+$1.20/天（+35%）"；第一週或無法比較為 "—" */
export function fmtChange(c: WeekRow["change"]): string {
  if (!c) return "—";
  const sign = c.perDayUsd > 0 ? "+" : c.perDayUsd < 0 ? "−" : "±";
  const usd = `${sign}$${Math.abs(c.perDayUsd).toFixed(2)}/天`;
  if (c.pct === null) return `${usd}（—）`;
  return `${usd}（${c.pct > 0 ? "+" : c.pct < 0 ? "−" : "±"}${Math.abs(c.pct)}%）`;
}

/** 預算狀態文字；沒設預算為 "—" */
export function levelLabel(level: WeekRow["level"]): string {
  return level === "over" ? "超標" : level === "warn" ? "接近上限" : level === "ok" ? "正常" : "—";
}
