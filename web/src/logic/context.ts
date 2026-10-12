import type { AgentState } from "@shared/types";
import { contextRatio } from "./format";

/** context 視窗用量等級：ok＝還很夠；high＝快滿了；full＝快爆了 */
export type ContextLevel = "ok" | "high" | "full";

export const CONTEXT_HIGH = 0.8;
export const CONTEXT_FULL = 0.95;

/** 缺 usage／上限時一律 ok（沒資料就不嚇人）。offline 不看 */
export function contextLevel(agent: Pick<AgentState, "usage" | "state">): ContextLevel {
  if (agent.state === "offline") return "ok";
  const r = contextRatio(agent.usage);
  if (r === undefined) return "ok";
  return r >= CONTEXT_FULL ? "full" : r >= CONTEXT_HIGH ? "high" : "ok";
}

/** 整數百分比，給文字用 */
export function contextPercent(agent: Pick<AgentState, "usage">): number {
  return Math.round((contextRatio(agent.usage) ?? 0) * 100);
}

/** 泡泡／名牌上的 context 警示文字；ok 時回 null */
export function contextWarning(agent: Pick<AgentState, "usage" | "state">): string | null {
  const level = contextLevel(agent);
  if (level === "ok") return null;
  const pct = contextPercent(agent);
  return level === "full" ? `context 要爆了（${pct}%）` : `context 快滿了（${pct}%）`;
}
