import type { AgentState } from "@shared/types";
import { fmtDuration } from "./format";

/** 等待超過這麼久就視覺強調，並再提醒一次 */
export const WAIT_REMIND_MS = 5 * 60_000;

/** 進入 waiting 的時間；舊資料沒有 stateSince 時退回 updatedAt */
export function waitSince(a: AgentState): number {
  return a.stateSince ?? a.updatedAt;
}

/** 提醒只對有 stateSince 的 agent：updatedAt 每次更新都會變，拿來當回合 key 會一直換新、重複提醒 */
export function canRemind(a: AgentState): boolean {
  return typeof a.stateSince === "number";
}

/** 一個「等待回合」的識別：同一 agent 離開 waiting 再進入，stateSince 會變，就是新回合 */
export function episodeKey(a: AgentState): string {
  return `${a.id}@${waitSince(a)}`;
}

/** 所有 waiting 的 agent，等最久的在最前面（同時間以 id 穩定排序） */
export function waitingQueue(agents: AgentState[]): AgentState[] {
  return agents
    .filter((a) => a.state === "waiting")
    .sort((a, b) => waitSince(a) - waitSince(b) || a.id.localeCompare(b.id));
}

/** 等待時間（毫秒，不小於 0） */
export function waitedMs(a: AgentState, now: number): number {
  return Math.max(0, now - waitSince(a));
}

/** 恰好滿門檻就算（>=） */
export function isLongWait(a: AgentState, now: number): boolean {
  return waitedMs(a, now) >= WAIT_REMIND_MS;
}

export function waitReasonLabel(a: AgentState): string {
  return a.waitingReason === "permission" ? "等你核准" : "等你回覆";
}

/** 「3 分」／「<1 分」 */
export function fmtWaited(a: AgentState, now: number): string {
  return fmtDuration(waitedMs(a, now));
}

/**
 * 該不該再提醒一次。handled 是已處理（提醒過、或載入時就已超時而放棄）的回合 key。
 * baseline=true（載入後第一份 snapshot、或斷線重連的 snapshot）：
 *   已超過門檻的回合直接記為 handled、不提醒，避免每次重新整理就連環響。
 * 回傳 due（這次要提醒的）與新的 handled（已不在 waiting 的回合會被清掉，Set 不會無限長大）。
 */
export function remindersDue(
  agents: AgentState[],
  now: number,
  handled: ReadonlySet<string>,
  baseline = false,
): { due: AgentState[]; handled: Set<string> } {
  const next = new Set<string>();
  const due: AgentState[] = [];
  for (const a of waitingQueue(agents)) {
    if (!canRemind(a)) continue;
    const key = episodeKey(a);
    if (handled.has(key)) {
      next.add(key);
    } else if (isLongWait(a, now)) {
      next.add(key);
      if (!baseline) due.push(a);
    }
  }
  return { due, handled: next };
}
