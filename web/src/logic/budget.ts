/** 每日預算：config.json 的 budget.dailyUsd；缺漏或不是正數＝功能關閉 */

export type BudgetLevel = "ok" | "warn" | "over";

export const BUDGET_WARN = 0.8;

export function dailyBudget(cfg: unknown): number | null {
  const b = (cfg as { budget?: { dailyUsd?: unknown } } | null | undefined)?.budget;
  const v = b?.dailyUsd;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/** ≥80% 橘、≥100% 紅；沒設預算或成本壞值都是 ok */
export function budgetLevel(costUsd: number | undefined, budget: number | null): BudgetLevel {
  if (budget === null || typeof costUsd !== "number" || !Number.isFinite(costUsd)) return "ok";
  if (costUsd >= budget) return "over";
  return costUsd >= budget * BUDGET_WARN ? "warn" : "ok";
}

/** 本地日期 YYYY-MM-DD */
export function localDateKey(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

/** 上次預算通知：本地日期與當時的成本 */
export type BudgetAlertRecord = { date: string; cost: number };

/** 解析 localStorage 內容；相容舊版純日期字串（成本視為 0）。壞值回傳 null */
export function parseBudgetAlert(raw: string | null): BudgetAlertRecord | null {
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return { date: raw, cost: 0 };
  try {
    const v = JSON.parse(raw) as { date?: unknown; cost?: unknown };
    if (typeof v.date === "string" && typeof v.cost === "number" && Number.isFinite(v.cost)) {
      return { date: v.date, cost: v.cost };
    }
  } catch {
    // 壞值當沒發過
  }
  return null;
}

/**
 * 超標、今天還沒通知過、且成本跟上次通知時不同才該通知。
 * costUsd 是 todayUsage() 的今日成本：後端帶的是帳本的 usageToday（每天從 0 起算），
 * 所以實務上「今天還沒通知過」就足以判斷。「成本跟上次不同」是給舊版後端的保險：
 * 那時 todayUsage 退回 store 內 session 的累計值，跨午夜後數字完全沒變＝沒有新花費，不該再響；
 * 累計值也會因 session 離開而變小，所以不能只看「比上次高」。
 */
export function shouldAlertBudget(
  costUsd: number | undefined,
  budget: number | null,
  last: BudgetAlertRecord | null,
  today: string,
): boolean {
  if (budgetLevel(costUsd, budget) !== "over") return false;
  if (!last) return true;
  return last.date !== today && costUsd !== last.cost;
}

/** 今日用量：後端一律帶帳本算的 usageToday（今天實際新增，可能是 0），實務上不會退回 usage；fallback 只給舊版後端／測試用（usage 為累計加總，會偏高） */
export function todayUsage<U>(s: { usage?: U; usageToday?: U } | null | undefined): U | undefined {
  return s?.usageToday ?? s?.usage;
}
