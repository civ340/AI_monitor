import type { AgentState } from "./types";

/**
 * 「疑似卡住」的共用定義。store 用 STALL_MS 判定 stalled；
 * 桌面通知（web/src/logic/notify.ts）與 LINE 推播（server/linePush.ts）都用 stalledResident 決定要不要提醒，
 * 兩邊才不會對「誰算卡住」有不同答案。
 */

/** working 但超過這麼久沒有真實活動 → stalled */
export const STALL_MS = 10 * 60_000;

/**
 * 要不要為這個 agent 的卡住提醒：resident、working、且 store 標了 stalled。
 * subagent 沒有自己的活動訊號（借 parent 的），卡住時 parent 會一起 stalled，同一件事不提醒兩次。
 */
export function stalledResident(a: Pick<AgentState, "kind" | "state" | "stalled">): boolean {
  return a.kind === "resident" && a.state === "working" && a.stalled === true;
}
