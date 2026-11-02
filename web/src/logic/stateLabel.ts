import type { AgentState } from "@shared/types";
import { contextLevel } from "./context";

const STATE_LABEL: Record<AgentState["state"], string> = {
  working: "工作中",
  idle: "發呆中",
  waiting: "等你回覆",
  error: "出錯了",
  offline: "下班了",
};

/** 名牌／迷你清單上的狀態文字：waiting 要分是等核准還是等下一步，卡住也要講 */
export function stateLabel(a: AgentState): string {
  if (a.state === "error") return "出錯了";
  if (a.state === "waiting") return a.waitingReason === "permission" ? "等你核准" : "等你回覆";
  if (a.stalled) return "好像卡住了";
  const lvl = contextLevel(a);
  if (lvl !== "ok") return lvl === "full" ? "context 要爆了" : "context 快滿了";
  return STATE_LABEL[a.state];
}
