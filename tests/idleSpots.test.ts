import { describe, it, expect } from "vitest";
import { GAME_CHANCE, hashUnit, idleSpots } from "../web/src/logic/lounge";

const ids = Array.from({ length: 40 }, (_, i) => `claude:${i.toString(16).padStart(8, "0")}`);

describe("idleSpots：閒置的人去玩電腦還是去茶水間", () => {
  it("同一個時段結果固定；每個人只會在一處；座位不重複、不超過上限", () => {
    const a = idleSpots(ids.slice(0, 6), 100, 3);
    const b = idleSpots(ids.slice(0, 6), 100, 3);
    expect([...a.game]).toEqual([...b.game]);
    expect(a.lounge).toEqual(b.lounge);
    expect(a.game.size + a.lounge.length).toBe(6);
    expect(a.game.size).toBeLessThanOrEqual(3);
    const seats = [...a.game.values()];
    expect(new Set(seats).size).toBe(seats.length);
    for (const s of seats) expect(s >= 0 && s < 3).toBe(true);
    for (const id of a.lounge) expect(a.game.has(id)).toBe(false);
  });

  it("沒有座位 → 全部去茶水間；機率 1 且座位夠 → 全部玩電腦", () => {
    expect(idleSpots(ids.slice(0, 4), 1, 0).lounge).toHaveLength(4);
    const all = idleSpots(ids.slice(0, 3), 1, 3, 1);
    expect(all.game.size).toBe(3);
    expect(all.lounge).toEqual([]);
  });

  it("前面的人離開時，留下來的人不換座位", () => {
    let slot = 0;
    let full: ReturnType<typeof idleSpots> | undefined;
    // 找一個三個人都去玩電腦的時段
    for (; slot < 500; slot++) {
      full = idleSpots(ids.slice(0, 3), slot, 3);
      if (full.game.size === 3) break;
    }
    expect(full!.game.size).toBe(3);
    const rest = idleSpots(ids.slice(1, 3), slot, 3, GAME_CHANCE, full!.game);
    for (const id of ids.slice(1, 3)) expect(rest.game.get(id)).toBe(full!.game.get(id));
    // 新來的人不會搶走已經坐著的人的位子
    const more = idleSpots([ids[10]!, ...ids.slice(1, 3)], slot, 3, 1, rest.game);
    for (const id of ids.slice(1, 3)) expect(more.game.get(id)).toBe(full!.game.get(id));
  });

  it("prev 裡的座位不合法（超出範圍、重複）就忽略；換時段不想玩的人照樣離開", () => {
    const prev = new Map([[ids[0]!, 7], [ids[1]!, 0], [ids[2]!, 0]]);
    const r = idleSpots(ids.slice(0, 3), 5, 3, 1, prev);
    expect(r.game.get(ids[1]!)).toBe(0);
    const seats = [...r.game.values()];
    expect(new Set(seats).size).toBe(seats.length);
    expect(seats.every((s) => s >= 0 && s < 3)).toBe(true);
    expect(idleSpots([ids[0]!], 5, 3, 0, new Map([[ids[0]!, 1]])).lounge).toEqual([ids[0]]);
  });

  it("換時段會重抽：長期來看大約 GAME_CHANCE 的比例去玩電腦，而且同一個人不會永遠固定一邊", () => {
    let games = 0;
    let total = 0;
    for (let slot = 0; slot < 200; slot++) {
      const r = idleSpots(ids.slice(0, 1), slot, 3);
      games += r.game.size;
      total++;
    }
    expect(games / total).toBeGreaterThan(GAME_CHANCE - 0.15);
    expect(games / total).toBeLessThan(GAME_CHANCE + 0.15);
    expect(games).toBeGreaterThan(0);
    expect(games).toBeLessThan(total);
  });

  it("沒有上一輪座位時從第 0 台（最左邊）開始坐", () => {
    const r = idleSpots(ids.slice(0, 3), 1, 3, 1);
    expect([...r.game.values()]).toEqual([0, 1, 2]);
    expect(idleSpots([ids[5]!], 9, 3, 1).game.get(ids[5]!)).toBe(0);
  });

  it("hashUnit 在 0..1 之間且穩定", () => {
    for (const id of ids) {
      const v = hashUnit(id);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
      expect(hashUnit(id)).toBe(v);
    }
  });
});
