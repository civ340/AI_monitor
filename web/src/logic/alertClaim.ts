import type { AgentState } from "@shared/types";
import type { AlertKind } from "./notify";
import { contextLevel } from "./context";
import { episodeKey, waitSince } from "./waitQueue";

/**
 * 多視窗（主頁 + 迷你）同一事件只出一次聲／通知：每個提示有確定性的 key，視窗送出前先到
 * localStorage 認領（`aim.alertClaim:<key>:<channel>`），認領成功的才輸出。這裡只放純判斷；讀寫在 alerts.ts。
 *
 * 流程：讀 → 別人已 done 就放棄；別人未 done 且還新 → 等一小段再重讀；未 done 但太舊（認領者可能已關掉
 * 或被節流）→ 接手 → 否則寫入自己的認領 → 等 CLAIM_CONFIRM_MS 後讀回，還是自己才輸出，輸出後寫 done:true。
 * 同時寫入時後寫的贏；接手走同一套寫→讀回，原認領者之後醒來讀回會發現不是自己，不會重複輸出。
 * 視窗關閉（pagehide）會清掉自己未完成的認領。
 */

export const CLAIM_PREFIX = "aim.alertClaim:";
/** 寫入後等多久讀回確認 */
export const CLAIM_CONFIRM_MS = 150;
/** 背景視窗認領前多等一下，讓可見視窗優先 */
export const HIDDEN_CLAIM_DELAY_MS = 400;
/** 認領超過這麼久就視為過期（可重新認領、會被清掉） */
export const CLAIM_TTL_MS = 10 * 60_000;

/** 別人的認領沒 done 且超過這麼久：認領者大概死了或被節流，接手 */
export const CLAIM_TAKEOVER_MS = 5_000;
/** 看到別人未完成的新認領後，隔多久再檢查一次 */
export const CLAIM_RECHECK_MS = 1_800;
/** 最多重查幾次（涵蓋到 CLAIM_TAKEOVER_MS 之後，時鐘怪異時也不會無限等） */
export const CLAIM_MAX_RECHECKS = 6;
/** 視窗可見性登記（`aim.win:<id>`）：心跳間隔與過期時間 */
export const WIN_PREFIX = "aim.win:";
export const WIN_HEARTBEAT_MS = 10_000;
export const WIN_STALE_MS = 30_000;

export type ClaimRecord = { by: string; ts: number; done?: boolean };
export type WinRecord = { visible: boolean; ts: number };
export type Channel = "sound" | "notify";

/**
 * 同一件事在兩個視窗要算出同一個 key，所以只用 SSE 資料（id／stateSince／等級／本地日期），
 * 絕不用 Date.now()。
 * - permission／input：kind + agent + 進入 waiting 的時間（input 升級成 permission 是不同 kind，各自一次）
 * - context：agent + 轉進的等級 + stateSince
 * - reminder：agent + 等待回合
 */
export function alertKey(kind: Exclude<AlertKind, "budget">, agent: AgentState): string {
  if (kind === "reminder") return `reminder:${episodeKey(agent)}`;
  if (kind === "context") return `context:${agent.id}:${contextLevel(agent)}:${agent.stateSince ?? 0}`;
  // 同一段 working 只算一件事：卡住→恢復→又卡住不重複提醒
  if (kind === "stalled") return `stalled:${agent.id}:${agent.stateSince ?? 0}`;
  return `${kind}:${agent.id}:${waitSince(agent)}`;
}

export function budgetKey(localDate: string): string {
  return `budget:${localDate}`;
}

export function claimStorageKey(key: string, channel: Channel): string {
  return `${CLAIM_PREFIX}${key}:${channel}`;
}

export function parseClaim(raw: string | null | undefined): ClaimRecord | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<ClaimRecord> | null;
    if (!v || typeof v.by !== "string" || typeof v.ts !== "number" || !Number.isFinite(v.ts)) return null;
    return v.done === true ? { by: v.by, ts: v.ts, done: true } : { by: v.by, ts: v.ts };
  } catch {
    return null;
  }
}

/** 紀錄過期：太舊，或 ts 在未來太多（時鐘被調過） */
export function claimExpired(c: ClaimRecord, now: number): boolean {
  const age = now - c.ts;
  return age > CLAIM_TTL_MS || age < -CLAIM_TTL_MS;
}

/**
 * 讀到目前紀錄後怎麼做：write＝寫入自己的認領；skip＝別人已送出（done）；
 * wait＝別人剛認領還沒完成，稍後重讀；別人未完成但超過 CLAIM_TAKEOVER_MS ＝ write（接手）
 */
export function claimDecision(current: ClaimRecord | null, now: number, windowId: string): "write" | "skip" | "wait" {
  if (!current || claimExpired(current, now)) return "write";
  if (current.by === windowId) return "write";
  if (current.done) return "skip";
  return now - current.ts >= CLAIM_TAKEOVER_MS ? "write" : "wait";
}

/** 讀回確認：紀錄仍是自己的才輸出 */
export function claimConfirmed(current: ClaimRecord | null, windowId: string): boolean {
  return current?.by === windowId;
}

/** 視窗關閉時：紀錄還是自己的而且沒 done（認領了卻沒來得及輸出）才該移除 */
export function shouldDropOwnClaim(current: ClaimRecord | null, windowId: string): boolean {
  return current?.by === windowId && !current.done;
}

/** 該清掉的 localStorage key（過期或壞掉的認領紀錄）。只看 aim.alertClaim: 開頭 */
export function expiredClaimKeys(entries: { key: string; raw: string | null }[], now: number): string[] {
  const out: string[] = [];
  for (const { key, raw } of entries) {
    if (!key.startsWith(CLAIM_PREFIX)) continue;
    const c = parseClaim(raw);
    if (!c || claimExpired(c, now)) out.push(key);
  }
  return out;
}

/**
 * 這個視窗現在能送哪些管道。聲音要「開著且 AudioContext 能出聲」，桌面通知要「開著且權限 granted」
 * （權限在呼叫當下讀，不快取）。不能送的管道不去認領，讓別的視窗接手。
 */
export function channelsFor(s: {
  soundOn: boolean;
  audioRunning: boolean;
  notifyOn: boolean;
  permission: string;
}): Channel[] {
  const out: Channel[] = [];
  if (s.soundOn && s.audioRunning) out.push("sound");
  if (s.notifyOn && s.permission === "granted") out.push("notify");
  return out;
}

/** storage 事件對應的設定同步：key 不是這個設定回 undefined（不變）；被清掉（null）用 fallback */
export function flagFromStorage(
  e: { key: string | null; newValue: string | null },
  key: string,
  fallback: boolean,
): boolean | undefined {
  if (e.key === null) return fallback; // localStorage.clear()
  if (e.key !== key) return undefined;
  return e.newValue === null ? fallback : e.newValue === "1";
}

export function winStorageKey(windowId: string): string {
  return `${WIN_PREFIX}${windowId}`;
}

export function parseWin(raw: string | null | undefined): WinRecord | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<WinRecord> | null;
    if (!v || typeof v.visible !== "boolean" || typeof v.ts !== "number" || !Number.isFinite(v.ts)) return null;
    return { visible: v.visible, ts: v.ts };
  } catch {
    return null;
  }
}

/** 有沒有「別的」視窗現在可見（心跳沒過期才算；視窗沒正常關閉時紀錄會自然過期） */
export function othersVisible(entries: { key: string; raw: string | null }[], windowId: string, now: number): boolean {
  const self = winStorageKey(windowId);
  for (const { key, raw } of entries) {
    if (!key.startsWith(WIN_PREFIX) || key === self) continue;
    const w = parseWin(raw);
    if (w && w.visible && Math.abs(now - w.ts) <= WIN_STALE_MS) return true;
  }
  return false;
}

/** 認領前的延遲：只有自己在背景、而且另一個視窗正看得到時才讓位；否則立刻認領 */
export function claimDelayMs(selfHidden: boolean, otherVisible: boolean): number {
  return selfHidden && otherVisible ? HIDDEN_CLAIM_DELAY_MS : 0;
}

/** 該清掉的 aim.win: 紀錄（壞掉或久沒心跳） */
export function expiredWinKeys(entries: { key: string; raw: string | null }[], now: number): string[] {
  const out: string[] = [];
  for (const { key, raw } of entries) {
    if (!key.startsWith(WIN_PREFIX)) continue;
    const w = parseWin(raw);
    if (!w || Math.abs(now - w.ts) > CLAIM_TTL_MS) out.push(key);
  }
  return out;
}
