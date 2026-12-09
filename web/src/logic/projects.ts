import type { ProjectUsage } from "@shared/types";
import { projectName } from "./format";

export type ProjectRow = {
  key: string;
  /** 表格上顯示的名稱：資料夾名；兩個專案同名時加上上一層（parent/name） */
  label: string;
  /** 滑鼠移上去看的完整路徑 */
  title: string;
  /** 「不明」那列（沒有工作目錄） */
  unknown: boolean;
  sessions: number;
  tokens: number;
  costUsd: number;
  /** 占這段期間總成本的百分比（0–100，整數）；總成本 0 時為 0 */
  sharePct: number;
};

function lastTwo(cwd: string): string {
  const parts = cwd.split(/[\\/]+/).filter((p) => p !== "" && !/^[A-Za-z]:$/.test(p));
  return parts.slice(-2).join("/") || cwd;
}

/** /api/summary/projects 的結果 → 表格列。順序沿用後端（成本高的在前、不明的最後） */
export function projectRows(list: readonly ProjectUsage[]): ProjectRow[] {
  const total = list.reduce((s, p) => s + (Number.isFinite(p.usage.costUsd) ? p.usage.costUsd : 0), 0);
  const counts = new Map<string, number>();
  for (const p of list) {
    const n = projectName(p.cwd);
    if (n) counts.set(n.toLowerCase(), (counts.get(n.toLowerCase()) ?? 0) + 1);
  }
  return list.map((p, i) => {
    const name = projectName(p.cwd);
    const dup = name !== "" && (counts.get(name.toLowerCase()) ?? 0) > 1;
    const label = p.cwd === undefined ? "（不明）" : name === "" ? p.cwd : dup ? lastTwo(p.cwd) : name;
    const u = p.usage;
    const cost = Number.isFinite(u.costUsd) ? u.costUsd : 0;
    return {
      key: p.cwd ?? `unknown-${i}`,
      label,
      unknown: p.cwd === undefined,
      title: p.cwd ?? "monitor 加上專案統計之前的紀錄，或沒有回報工作目錄的 agent",
      sessions: p.sessions,
      tokens: u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheCreationTokens,
      costUsd: cost,
      sharePct: total > 0 ? Math.round((cost / total) * 100) : 0,
    };
  });
}

/**
 * 表格底部的合計。session 數用後端去重過的總數（換過專案的 session 在各列都算一次，加總會重複）；
 * 專案數不含「不明」那列。
 */
export function projectTotals(
  rows: readonly ProjectRow[],
  sessions: number,
): { projects: number; sessions: number; tokens: number; costUsd: number } {
  return rows.reduce((t, r) => ({ ...t, tokens: t.tokens + r.tokens, costUsd: t.costUsd + r.costUsd }), {
    projects: rows.filter((r) => !r.unknown).length,
    sessions,
    tokens: 0,
    costUsd: 0,
  });
}
