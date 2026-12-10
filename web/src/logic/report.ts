/**
 * 每日報告 → Markdown。純函式。只用摘要裡的數字與名稱（專案資料夾名、agent 名稱），
 * 摘要本身不含任何對話內容，這裡也不加。
 */
import type { DaySummary, TodaySummary } from "@shared/types";
import { fmtDuration, fmtTokens, fmtUsd, projectName } from "./format";
import { fmtHours, shortDate, weekdayLabel } from "./days";
import { budgetLevel, localDateKey, todayUsage } from "./budget";
import { fmtChange, levelLabel, weekLabel, weeklyCost } from "./weekly";

export type ReportInput = {
  summary: TodaySummary;
  /** config 的每日預算；沒設就是 null／省略 */
  budget?: number | null;
  /** 選填：近幾天的逐日資料，會附一段表格 */
  days?: readonly DaySummary[];
};

/** 表格儲存格：換行與 | 會弄壞表格 */
function cell(s: string): string {
  return s.replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|");
}

export function reportDate(summary: TodaySummary): string {
  return localDateKey(new Date(summary.since));
}

export function reportFilename(summary: TodaySummary): string {
  return `ai-monitor-${reportDate(summary)}.md`;
}

export function buildReport({ summary, budget = null, days }: ReportInput): string {
  const date = reportDate(summary);
  const L: string[] = [];
  L.push(`# AI Monitor 日報 ${date}（週${weekdayLabel(summary.since)}）`, "");

  const residents = summary.agents.filter((a) => a.kind === "resident").sort((a, b) => b.workingMs - a.workingMs);
  const totalWork = residents.reduce((n, a) => n + a.workingMs, 0);
  const totalWait = residents.reduce((n, a) => n + a.waitingMs, 0);
  L.push("## Agent 工時", "");
  if (residents.length === 0) {
    L.push("今天沒有常駐 agent 的紀錄。", "");
  } else {
    L.push("| Agent | 專案 | 工作 | 等待 |", "| --- | --- | --- | --- |");
    for (const a of residents) {
      L.push(`| ${cell(a.name)} | ${cell(projectName(a.cwd) || "—")} | ${fmtDuration(a.workingMs)} | ${fmtDuration(a.waitingMs)} |`);
    }
    L.push(`| **合計** | | **${fmtDuration(totalWork)}** | **${fmtDuration(totalWait)}** |`, "");
  }

  const sub = summary.subagents;
  L.push("## 臨時同事（subagent）", "");
  const types = Object.entries(sub.byType ?? {}).sort((a, b) => b[1].count - a[1].count);
  if (sub.count === 0) {
    L.push("今天沒有派出 subagent。", "");
  } else {
    L.push(`共派出 ${sub.count} 位，累計 ${fmtDuration(sub.totalMs)}。`, "");
    L.push("| 類型 | 數量 | 累計時間 |", "| --- | --- | --- |");
    for (const [name, v] of types) L.push(`| ${cell(name)} | ${v.count} | ${fmtDuration(v.totalMs)} |`);
    L.push("");
  }

  const usage = todayUsage(summary);
  const exact = summary.usageToday !== undefined;
  L.push("## Token 與成本", "");
  if (usage) {
    L.push(
      `- Input：${fmtTokens(usage.inputTokens)}`,
      `- Output：${fmtTokens(usage.outputTokens)}`,
      `- Cache 讀取：${fmtTokens(usage.cacheReadTokens)}`,
      `- Cache 寫入：${fmtTokens(usage.cacheCreationTokens)}`,
      `- 估算成本：${fmtUsd(usage.costUsd)}（有 Claude Code 原生值就用原生值，否則依內建價格表估算；非正式帳單）`,
    );
    L.push(exact ? "- 統計方式：monitor 觀察到的當日增量（啟動前已花掉的不計）" : "- 統計方式：目前 session 累計值加總（近似值，含今天以前的用量）");
    if (typeof budget === "number" && budget > 0) {
      const level = budgetLevel(usage.costUsd, budget);
      const pct = Math.round((usage.costUsd / budget) * 100);
      const tag = level === "over" ? "，已超標" : level === "warn" ? "，接近上限" : "";
      L.push(`- 每日預算：${fmtUsd(budget)}，已用 ${pct}%${tag}`);
    }
    L.push("");
  } else {
    L.push("沒有用量資料。", "");
  }

  if (days && days.length > 0) {
    L.push(`## 近 ${days.length} 天`, "");
    L.push("| 日期 | 工作 | 等待 | Subagent | 成本 |", "| --- | --- | --- | --- | --- |");
    for (const d of days) {
      L.push(`| ${shortDate(d.date)}（${weekdayLabel(d.since)}） | ${fmtHours(d.workingMs)} | ${fmtHours(d.waitingMs)} | ${d.subagents.count} | ${fmtUsd(d.usage.costUsd)} |`);
    }
    L.push("");
  }

  // 每週成本：只在 7 天以上（30 天分頁匯出）時附上；7 天最多跨兩週，意義不大
  if (days && days.length > 7) {
    const weeks = weeklyCost(days, typeof budget === "number" && budget > 0 ? budget : null, date);
    L.push("## 每週成本", "");
    L.push("| 週 | 成本 | 每個有花費日平均 | 比上週（每天平均，不含今天） | 預算 |", "| --- | --- | --- | --- | --- |");
    for (const w of [...weeks].reverse()) {
      const budgetCell = w.budgetUsd === null ? "—" : `${fmtUsd(w.budgetUsd)}（${levelLabel(w.level)}）`;
      L.push(`| ${weekLabel(w)} | ${fmtUsd(w.costUsd)} | ${fmtUsd(w.avgPerActiveDay ?? undefined)} | ${fmtChange(w.change)} | ${budgetCell} |`);
    }
    L.push("");
  }

  L.push("---","由 AI Monitor 自動產生。成本以 Claude Code 原生值優先，沒有時為 token 估算。", "");
  return L.join("\n");
}
