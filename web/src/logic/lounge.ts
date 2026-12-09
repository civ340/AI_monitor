import type { AgentRunState } from "@shared/types";

/** idle 超過這麼久，resident 就走去茶水間 */
export const LOUNGE_AFTER_MS = 5 * 60_000;

/**
 * 更新「從什麼時候開始閒置」。不是 idle → 清掉；本來就在 idle 沿用舊值（心跳不重算）；
 * 剛變 idle → 以 baseTs（agent 自己回報的最後活動時間，沒有就是現在）起算。
 */
export function nextIdleSince(
  prev: number | undefined,
  state: AgentRunState,
  baseTs: number | undefined,
  now: number,
): number | undefined {
  if (state !== "idle") return undefined;
  if (prev !== undefined) return prev;
  return typeof baseTs === "number" && baseTs > 0 && baseTs <= now ? baseTs : now;
}

export function shouldLounge(
  idleSince: number | undefined,
  now: number,
  after = LOUNGE_AFTER_MS,
): boolean {
  return idleSince !== undefined && now - idleSince >= after;
}

/** 閒置的人每隔這麼久重新抽一次「去玩電腦還是去茶水間」，看起來才會輪流換人 */
export const IDLE_ROTATE_MS = 8 * 60_000;
/** 每一輪去玩電腦的機率（有空位才去） */
export const GAME_CHANCE = 0.65;

/** 字串 → 0..1 的穩定值（FNV-1a） */
export function hashUnit(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10007) / 10007;
}

/**
 * 閒置太久的常駐要去哪：玩電腦（seat＝第幾台）或茶水間。純函式、確定性：
 * 同一個 slot（Math.floor(now / IDLE_ROTATE_MS)）內「玩電腦還是去茶水間」固定，不會每次重算就換地方。
 * 座位：prev（上一次的分配）裡還在玩的人優先坐回原位，別人來來去去時不會被擠去換位子；
 * 其他人從第 0 台（畫面最左邊、離工位的專案牌最遠）開始找空位 —— 人少時就不會站到牌子前面擋住。
 * ids 的順序是搶座位的優先順序（呼叫端傳工位順序）；座位滿了的人一律去茶水間。
 */
export function idleSpots(
  ids: readonly string[],
  slot: number,
  seats: number,
  chance = GAME_CHANCE,
  prev?: ReadonlyMap<string, number>,
): { game: Map<string, number>; lounge: string[] } {
  const wantsGame = (id: string): boolean => hashUnit(`${id}:${slot}`) < chance;
  const game = new Map<string, number>();
  const taken = new Set<number>();
  for (const id of ids) {
    const s = prev?.get(id);
    if (s === undefined || s < 0 || s >= seats || taken.has(s) || !wantsGame(id)) continue;
    taken.add(s);
    game.set(id, s);
  }
  const lounge: string[] = [];
  for (const id of ids) {
    if (game.has(id)) continue;
    if (taken.size >= seats || !wantsGame(id)) {
      lounge.push(id);
      continue;
    }
    let seat = 0;
    while (taken.has(seat)) seat++;
    taken.add(seat);
    game.set(id, seat);
  }
  return { game, lounge };
}
