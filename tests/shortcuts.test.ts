import { describe, it, expect } from "vitest";
import type { AgentState } from "@shared/types";
import { nextId, shortcutFor } from "../web/src/logic/shortcuts";
import { alertsForChange, stalledAlertFor } from "../web/src/logic/notify";
import { alertKey } from "../web/src/logic/alertClaim";

function agent(p: Partial<AgentState> = {}): AgentState {
  return { id: "claude:a", kind: "resident", name: "Claude Code", state: "working", tasks: [], updatedAt: 0, stateSince: 100, ...p };
}

describe("鍵盤快捷鍵", () => {
  it("對應表：大小寫都吃", () => {
    expect(shortcutFor({ key: "t" })).toBe("theme");
    expect(shortcutFor({ key: "T" })).toBe("theme");
    expect(shortcutFor({ key: "s" })).toBe("scene");
    expect(shortcutFor({ key: "d" })).toBe("today");
    expect(shortcutFor({ key: "m" })).toBe("mini");
    expect(shortcutFor({ key: "f" })).toBe("fullscreen");
    expect(shortcutFor({ key: "Escape" })).toBe("close");
    expect(shortcutFor({ key: "x" })).toBeNull();
  });

  it("修飾鍵、長按、輸入法組字、輸入框裡都不攔", () => {
    expect(shortcutFor({ key: "t", ctrlKey: true })).toBeNull();
    expect(shortcutFor({ key: "f", metaKey: true })).toBeNull();
    expect(shortcutFor({ key: "s", altKey: true })).toBeNull();
    expect(shortcutFor({ key: "t", repeat: true })).toBeNull();
    expect(shortcutFor({ key: "t", isComposing: true })).toBeNull();
    expect(shortcutFor({ key: "t", target: { tagName: "input" } })).toBeNull();
    expect(shortcutFor({ key: "t", target: { tagName: "TEXTAREA" } })).toBeNull();
    expect(shortcutFor({ key: "t", target: { tagName: "DIV", isContentEditable: true } })).toBeNull();
    expect(shortcutFor({ key: "t", target: { tagName: "BUTTON" } })).toBe("theme");
  });

  it("沒有 key 的 keydown（自動填入等）不丟例外；別人處理過的按鍵（defaultPrevented）不攔", () => {
    expect(() => shortcutFor({})).not.toThrow();
    expect(shortcutFor({})).toBeNull();
    expect(shortcutFor({ key: undefined })).toBeNull();
    expect(shortcutFor({ key: "Escape", defaultPrevented: true })).toBeNull();
  });

  it("nextId 循環；不在清單裡回第一個", () => {
    const list = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(nextId(list, "a")).toBe("b");
    expect(nextId(list, "c")).toBe("a");
    expect(nextId(list, "zzz")).toBe("a");
    expect(nextId([], "a")).toBe("a");
  });
});

describe("疑似卡住的提醒", () => {
  it("只在轉換進入 stalled 時提醒一次", () => {
    expect(stalledAlertFor(agent(), agent({ stalled: true }))).toBe(true);
    expect(stalledAlertFor(agent({ stalled: true }), agent({ stalled: true }))).toBe(false);
    // 剛出現就已經卡住（例如重新整理）不吵
    expect(stalledAlertFor(undefined, agent({ stalled: true }))).toBe(false);
    // subagent 不提醒（parent 會一起 stalled）
    expect(stalledAlertFor(agent({ kind: "transient" }), agent({ kind: "transient", stalled: true }))).toBe(false);
    // 從 waiting 回到 working 且已經卡住 → 算新的一次
    expect(stalledAlertFor(agent({ state: "waiting" }), agent({ stalled: true }))).toBe(true);
  });

  it("alertsForChange 帶出 stalled；連線後第一份 snapshot 不帶", () => {
    const before = { hydrated: true, silentSync: 1, agents: { "claude:a": agent() } };
    const after = { silentSync: 1, agents: { "claude:a": agent({ stalled: true }) } };
    expect(alertsForChange(before, after).map((x) => x.kind)).toEqual(["stalled"]);
    expect(alertsForChange(before, { ...after, silentSync: 2 })).toEqual([]);
  });

  it("認領 key 以同一段 working（stateSince）為準", () => {
    expect(alertKey("stalled", agent({ stalled: true }))).toBe("stalled:claude:a:100");
    expect(alertKey("stalled", agent({ stalled: true, stateSince: 200 }))).not.toBe(alertKey("stalled", agent({ stalled: true })));
  });
});
