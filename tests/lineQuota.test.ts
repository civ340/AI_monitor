import { describe, it, expect } from "vitest";
import { lineBadge } from "../web/src/logic/lineQuota";

describe("lineBadge", () => {
  it("沒設定或還沒拿到 → 不顯示", () => {
    expect(lineBadge(null)).toBeNull();
    expect(lineBadge({ enabled: false })).toBeNull();
  });
  it("額度未知／無上限 → 只顯示 LINE", () => {
    expect(lineBadge({ enabled: true, quota: null, reserve: 10, gate: "all" })).toMatchObject({ text: "💬 LINE", level: "ok" });
    const b = lineBadge({ enabled: true, quota: { limit: null, used: 7, remaining: null, checkedAt: 0 }, reserve: 10, gate: "all" });
    expect(b).toMatchObject({ text: "💬 LINE", level: "ok" });
    expect(b!.title).toContain("7");
  });
  it("有上限 → 顯示剩幾則，依 gate 分級", () => {
    const q = { limit: 200, used: 150, remaining: 50, checkedAt: 0 };
    expect(lineBadge({ enabled: true, quota: q, reserve: 10, gate: "all" })).toMatchObject({ text: "💬 LINE 剩 50", level: "ok" });
    expect(lineBadge({ enabled: true, quota: { ...q, used: 195, remaining: 5 }, reserve: 10, gate: "budget" })).toMatchObject({ level: "low" });
    expect(lineBadge({ enabled: true, quota: { ...q, used: 200, remaining: 0 }, reserve: 10, gate: "none" })).toMatchObject({ text: "💬 LINE 額度用完", level: "out" });
  });
});
