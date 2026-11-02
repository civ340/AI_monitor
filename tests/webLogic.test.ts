import { describe, it, expect } from "vitest";
import type { AgentState, HistoryEvent } from "@shared/types";
import { contextRatio, fmtDuration, fmtTokens, fmtUsd, projectName } from "../web/src/logic/format";
import { axisTicks, buildTimelines } from "../web/src/logic/timeline";
import { alertFor, alertsForChange, contextAlertFor, titleWithCount, waitingCount } from "../web/src/logic/notify";
import { contextLevel, contextWarning } from "../web/src/logic/context";
import { budgetLevel, dailyBudget, localDateKey, parseBudgetAlert, shouldAlertBudget } from "../web/src/logic/budget";
import { bubbleText } from "../web/src/agentStyle";
import { cwdKey, layoutDesks } from "../web/src/logic/deskLayout";
import { daylightAt, lerpColor, phaseOf } from "../web/src/logic/daylight";
import { WAIT_REMIND_MS, fmtWaited, isLongWait, remindersDue, waitReasonLabel, waitingQueue } from "../web/src/logic/waitQueue";
import {
  CLAIM_PREFIX,
  CLAIM_TAKEOVER_MS,
  CLAIM_TTL_MS,
  HIDDEN_CLAIM_DELAY_MS,
  WIN_PREFIX,
  WIN_STALE_MS,
  alertKey,
  budgetKey,
  channelsFor,
  claimConfirmed,
  claimDecision,
  claimDelayMs,
  claimStorageKey,
  expiredClaimKeys,
  expiredWinKeys,
  flagFromStorage,
  othersVisible,
  parseClaim,
  shouldDropOwnClaim,
  winStorageKey,
} from "../web/src/logic/alertClaim";
import { nextIdleSince, shouldLounge } from "../web/src/logic/lounge";

function agent(p: Partial<AgentState>): AgentState {
  return { id: "claude:a", kind: "resident", name: "n", state: "idle", tasks: [], updatedAt: 0, ...p };
}

describe("數字格式化", () => {
  it("token 縮寫", () => {
    expect(fmtTokens(0)).toBe("0");
    expect(fmtTokens(999)).toBe("999");
    expect(fmtTokens(1234)).toBe("1.2K");
    expect(fmtTokens(1_234_567)).toBe("1.2M");
    expect(fmtTokens(99_990)).toBe("100K");
    expect(fmtTokens(undefined)).toBe("0");
    expect(fmtTokens(NaN)).toBe("0");
  });
  it("美元", () => {
    expect(fmtUsd(12.3456)).toBe("$12.35");
    expect(fmtUsd(0)).toBe("$0.00");
    expect(fmtUsd(0.004)).toBe("<$0.01");
    expect(fmtUsd(undefined)).toBe("—");
  });
  it("時長", () => {
    expect(fmtDuration(0)).toBe("0 分");
    expect(fmtDuration(30_000)).toBe("<1 分");
    expect(fmtDuration(7 * 60_000)).toBe("7 分");
    expect(fmtDuration(125 * 60_000)).toBe("2 小時 5 分");
  });
  it("專案資料夾名只取最後一段", () => {
    expect(projectName("C:\\lab\\AI_monitor")).toBe("AI_monitor");
    expect(projectName("/home/me/proj/")).toBe("proj");
    expect(projectName("C:\\")).toBe("");
    expect(projectName(undefined)).toBe("");
  });
  it("context 使用率", () => {
    expect(contextRatio({ contextTokens: 50, contextLimit: 200 })).toBe(0.25);
    expect(contextRatio({ contextTokens: 500, contextLimit: 200 })).toBe(1);
    expect(contextRatio({ contextTokens: 50 })).toBeUndefined();
    expect(contextRatio(undefined)).toBeUndefined();
  });
});

describe("時間軸色段", () => {
  const ev = (ts: number, from: HistoryEvent["from"], to: HistoryEvent["to"], id = "claude:a"): HistoryEvent => ({
    ts,
    id,
    name: "n",
    kind: "resident",
    from,
    to,
  });

  it("依轉換切段，最後一段算到 now，相鄰同狀態合併", () => {
    const rows = buildTimelines(
      [ev(100, null, "working"), ev(200, "working", "waiting"), ev(250, "waiting", "working"), ev(300, "working", "idle")],
      0,
      400,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.segs).toEqual([
      { state: "working", start: 100, end: 200 },
      { state: "waiting", start: 200, end: 250 },
      { state: "working", start: 250, end: 300 },
      { state: "idle", start: 300, end: 400 },
    ]);
  });

  it("離場（to=null）結束段落；offline 不畫", () => {
    const rows = buildTimelines([ev(100, null, "working"), ev(200, "working", null)], 0, 500);
    expect(rows[0]!.segs).toEqual([{ state: "working", start: 100, end: 200 }]);
    const off = buildTimelines([ev(100, "working", "offline")], 0, 500);
    expect(off[0]!.segs).toEqual([{ state: "working", start: 0, end: 100 }]);
  });

  it("第一個事件 from 非 null：補 since 起的前段", () => {
    const rows = buildTimelines([ev(300, "error", "idle")], 100, 400);
    expect(rows[0]!.segs).toEqual([
      { state: "error", start: 100, end: 300 },
      { state: "idle", start: 300, end: 400 },
    ]);
  });

  it("空／壞資料、transient 都略過，不崩潰", () => {
    expect(buildTimelines([], 0, 10)).toEqual([]);
    expect(buildTimelines(null as unknown as HistoryEvent[], 0, 10)).toEqual([]);
    const t = { ...ev(1, null, "working"), kind: "transient" as const };
    expect(buildTimelines([t, { bad: 1 } as unknown as HistoryEvent], 0, 10)).toEqual([]);
  });

  it("刻度：短範圍每小時、長範圍每 3 小時", () => {
    const base = new Date(2026, 9, 6, 0, 0, 0).getTime();
    const h = 3_600_000;
    expect(axisTicks(base, base + 5 * h)).toHaveLength(6);
    expect(axisTicks(base, base + 20 * h)).toHaveLength(7);
    expect(axisTicks(base, base)).toEqual([]);
  });
});

describe("通知觸發", () => {
  it("permission 一律通知（含新出現、input 升級）", () => {
    const next = agent({ state: "waiting", waitingReason: "permission" });
    expect(alertFor(agent({ state: "working" }), next)).toBe("permission");
    expect(alertFor(undefined, next)).toBe("permission");
    expect(alertFor(agent({ state: "waiting", waitingReason: "input" }), next)).toBe("permission");
  });
  it("input 只在之前是 working 時通知", () => {
    const next = agent({ state: "waiting", waitingReason: "input" });
    expect(alertFor(agent({ state: "working" }), next)).toBe("input");
    expect(alertFor(agent({ state: "idle" }), next)).toBeNull();
    expect(alertFor(undefined, next)).toBeNull();
  });
  it("已經在 waiting 不重複通知；非 waiting 不通知", () => {
    const w = agent({ state: "waiting", waitingReason: "permission" });
    expect(alertFor(w, { ...w, detail: "x" })).toBeNull();
    expect(alertFor(agent({ state: "working" }), agent({ state: "idle" }))).toBeNull();
  });
  it("等待數與標題", () => {
    expect(waitingCount([agent({ state: "waiting" }), agent({ state: "idle" }), agent({ state: "waiting" })])).toBe(2);
    expect(titleWithCount("AI", 2, true)).toBe("(2) AI");
    expect(titleWithCount("AI", 2, false)).toBe("AI");
    expect(titleWithCount("AI", 0, true)).toBe("AI");
  });
});

describe("cwd 分組配置", () => {
  it("同 cwd 相鄰、順序確定、整排置中", () => {
    const L = layoutDesks([
      { id: "c", cwd: "C:\\b" },
      { id: "a", cwd: "C:\\a" },
      { id: "b", cwd: "c:/A/" },
    ]);
    expect(L.slots.map((s) => s.id)).toEqual(["a", "b", "c"]);
    expect(L.groups).toHaveLength(2);
    expect(L.groups[0]!.count).toBe(2);
    const xs = L.slots.map((s) => s.x);
    expect(xs[0]! + xs[2]!).toBeCloseTo(0);
    // 組與組之間比組內多一段空隙
    expect(xs[2]! - xs[1]!).toBeGreaterThan(xs[1]! - xs[0]!);
  });
  it("沒有 cwd 的排最後；單人在中央；空清單", () => {
    const L = layoutDesks([{ id: "x" }, { id: "y", cwd: "/p" }]);
    expect(L.slots.map((s) => s.id)).toEqual(["y", "x"]);
    expect(layoutDesks([{ id: "solo" }]).slots[0]!.x).toBe(0);
    expect(layoutDesks([])).toEqual({ slots: [], groups: [] });
  });
  it("太多人會收攏在 maxSpan 內；既有人的相對順序不因新增而變", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `id${String(i).padStart(2, "0")}`, cwd: `/p${i % 3}` }));
    const L = layoutDesks(many);
    const xs = L.slots.map((s) => s.x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThanOrEqual(10.4 + 1e-9);
    const before = layoutDesks(many.slice(0, 6)).slots.map((s) => s.id);
    const after = layoutDesks(many).slots.map((s) => s.id).filter((id) => before.includes(id));
    expect(after).toEqual(before);
  });
  it("cwdKey 正規化", () => {
    expect(cwdKey("C:\\Lab\\X\\")).toBe("c:/lab/x");
    expect(cwdKey(undefined)).toBe("");
  });
});

describe("日夜階段", () => {
  it("階段判定", () => {
    expect(phaseOf(12)).toBe("day");
    expect(phaseOf(18)).toBe("dusk");
    expect(phaseOf(23)).toBe("night");
    expect(phaseOf(3)).toBe("night");
    expect(phaseOf(6)).toBe("dawn");
    expect(phaseOf(-1)).toBe("night");
  });
  it("白天最亮、夜晚最暗、黃昏偏暖，且連續", () => {
    const day = daylightAt(12);
    const night = daylightAt(23);
    expect(day.sun).toBe(1);
    expect(night.sun).toBeLessThan(day.sun);
    expect(daylightAt(18).warm).toBeGreaterThan(day.warm);
    // 午夜首尾相接
    expect(daylightAt(0).sky).toBe(daylightAt(24).sky);
    // 平滑：相鄰 6 分鐘差距很小
    expect(Math.abs(daylightAt(17.1).sun - daylightAt(17.0).sun)).toBeLessThan(0.02);
  });
  it("壞值不崩潰；顏色內插", () => {
    expect(daylightAt(NaN).phase).toBe("day");
    expect(lerpColor(0x000000, 0xffffff, 0.5)).toBe(0x808080);
    expect(lerpColor(0xff0000, 0x0000ff, 0)).toBe(0xff0000);
  });
});

describe("茶水間判斷", () => {
  const now = 10_000_000;
  it("剛變 idle 以最後活動時間起算，心跳不重算，離開 idle 清掉", () => {
    expect(nextIdleSince(undefined, "idle", now - 6 * 60_000, now)).toBe(now - 6 * 60_000);
    expect(nextIdleSince(123, "idle", now, now)).toBe(123);
    expect(nextIdleSince(123, "working", undefined, now)).toBeUndefined();
    expect(nextIdleSince(undefined, "idle", undefined, now)).toBe(now);
    expect(nextIdleSince(undefined, "idle", now + 1000, now)).toBe(now);
  });
  it("超過 5 分鐘才去", () => {
    expect(shouldLounge(now - 4 * 60_000, now)).toBe(false);
    expect(shouldLounge(now - 5 * 60_000, now)).toBe(true);
    expect(shouldLounge(undefined, now)).toBe(false);
  });
});

import { layoutLabels, overlapRatio, overlaps, rectOf, type LabelBox } from "../web/src/logic/labelLayout";

describe("名牌排開", () => {
  const box = (id: string, x: number, y: number, p = 1, full = false): LabelBox => ({ id, x, y, w: 80, h: 20, priority: p, full });
  const rects = (ps: ReturnType<typeof layoutLabels>) => ps.filter((p) => !p.hidden).map((p) => rectOf(p.x, p.y, 80, 20));

  it("不重疊的維持原位", () => {
    const out = layoutLabels([box("a", 100, 100), box("b", 300, 100)], 600, 400);
    expect(out.map((p) => [p.x, p.y])).toEqual([[100, 100], [300, 100]]);
  });
  it("重疊的往上疊，結果互不相交", () => {
    const out = layoutLabels([box("a", 100, 200), box("b", 110, 200), box("c", 105, 205), box("d", 95, 198)], 600, 400);
    const r = rects(out);
    for (let i = 0; i < r.length; i++) for (let j = i + 1; j < r.length; j++) expect(overlaps(r[i]!, r[j]!)).toBe(false);
  });
  it("高優先級的不被擠開", () => {
    const out = layoutLabels([box("lo", 100, 200, 1), box("hi", 100, 200, 4, true)], 600, 400);
    expect(out.find((p) => p.id === "hi")!.y).toBe(200);
    expect(out.find((p) => p.id === "lo")!.y).toBeLessThan(200);
  });
  it("擠出畫面上緣：精簡的藏起來，完整的留下", () => {
    const items = [box("a", 100, 30, 1), box("b", 100, 30, 1), box("c", 100, 30, 1, true)];
    const out = layoutLabels(items, 600, 400);
    expect(out.find((p) => p.id === "c")!.hidden).toBe(false);
    expect(out.some((p) => p.hidden)).toBe(true);
  });
  it("x 夾在畫面內", () => {
    const out = layoutLabels([box("a", -50, 100), box("b", 999, 100)], 600, 400);
    expect(out[0]!.x).toBe(44);
    expect(out[1]!.x).toBe(556);
  });
  it("白板重疊比例", () => {
    const area = { left: 0, top: 0, right: 100, bottom: 100 };
    expect(overlapRatio({ left: 200, top: 0, right: 300, bottom: 50 }, area)).toBe(0);
    expect(overlapRatio({ left: 50, top: 0, right: 150, bottom: 100 }, area)).toBeCloseTo(0.5);
  });
});

describe("名牌避開白板", () => {
  it("avoid 的名牌被推到障礙物上方，不 avoid 的不動", () => {
    const wall = { left: 0, top: 100, right: 300, bottom: 200 };
    const it = (id: string, avoid: boolean): LabelBox => ({ id, x: 100, y: 180, w: 80, h: 20, priority: 1, full: false, avoid });
    const out = layoutLabels([it("a", true)], 600, 400, [wall]);
    expect(out[0]!.y).toBeLessThanOrEqual(100 - 3);
    const out2 = layoutLabels([it("b", false)], 600, 400, [wall]);
    expect(out2[0]!.y).toBe(180);
  });
});

describe("context 警示等級", () => {
  const withCtx = (tokens: number | undefined, limit: number | undefined, p: Partial<AgentState> = {}) =>
    agent({ usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, contextTokens: tokens, contextLimit: limit }, ...p });
  it("門檻與邊界", () => {
    expect(contextLevel(withCtx(790, 1000))).toBe("ok");
    expect(contextLevel(withCtx(800, 1000))).toBe("high");
    expect(contextLevel(withCtx(949, 1000))).toBe("high");
    expect(contextLevel(withCtx(950, 1000))).toBe("full");
    expect(contextLevel(withCtx(2000, 1000))).toBe("full");
  });
  it("缺資料一律 ok，offline 也 ok", () => {
    expect(contextLevel(agent({}))).toBe("ok");
    expect(contextLevel(withCtx(900, undefined))).toBe("ok");
    expect(contextLevel(withCtx(undefined, 1000))).toBe("ok");
    expect(contextLevel(withCtx(900, 0))).toBe("ok");
    expect(contextLevel(withCtx(990, 1000, { state: "offline" }))).toBe("ok");
  });
  it("警示文字", () => {
    expect(contextWarning(withCtx(850, 1000))).toBe("context 快滿了（85%）");
    expect(contextWarning(withCtx(970, 1000))).toBe("context 要爆了（97%）");
    expect(contextWarning(withCtx(100, 1000))).toBeNull();
  });
  it("泡泡：卡住優先，其次 context，再來才是 detail", () => {
    const a = withCtx(850, 1000, { detail: "改檔案" });
    expect(bubbleText(a, 0)).toBe("context 快滿了（85%）");
    expect(bubbleText({ ...a, stalled: true }, 0)).toBe("好像卡住了…");
    expect(bubbleText(withCtx(100, 1000, { detail: "改檔案" }), 0)).toBe("改檔案");
  });
});

describe("context 轉換通知", () => {
  const at = (pct: number, p: Partial<AgentState> = {}) =>
    agent({ usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, contextTokens: pct * 10, contextLimit: 1000 }, ...p });
  const store = (agents: AgentState[], silentSync = 0, hydrated = true) => ({
    hydrated,
    silentSync,
    agents: Object.fromEntries(agents.map((a) => [a.id, a])),
  });
  it("ok→high、high→full、ok→full 各通知一次", () => {
    expect(contextAlertFor(at(50), at(80))).toBe(true);
    expect(contextAlertFor(at(80), at(95))).toBe(true);
    expect(contextAlertFor(at(50), at(97))).toBe(true);
  });
  it("同級、下降、全新出現、offline 都不通知", () => {
    expect(contextAlertFor(at(82), at(90))).toBe(false);
    expect(contextAlertFor(at(96), at(97))).toBe(false);
    expect(contextAlertFor(at(96), at(50))).toBe(false);
    expect(contextAlertFor(undefined, at(96))).toBe(false);
    expect(contextAlertFor(at(50), at(96, { state: "offline" }))).toBe(false);
  });
  it("offline→working 即使已在 85% 也不通知", () => {
    expect(contextAlertFor(at(85, { state: "offline" }), at(85, { state: "working" }))).toBe(false);
    expect(contextAlertFor(at(50, { state: "offline" }), at(85, { state: "working" }))).toBe(false);
  });
  it("alertsForChange：轉換才出，silentSync／未 hydrated 不出，重複快照不再出", () => {
    const prev = store([at(50)]);
    const next = store([at(85)]);
    expect(alertsForChange(prev, next).map((x) => x.kind)).toEqual(["context"]);
    expect(alertsForChange(prev, store([at(85)], 1))).toEqual([]);
    expect(alertsForChange(store([at(50)], 0, false), next)).toEqual([]);
    expect(alertsForChange(next, store([at(88)]))).toEqual([]);
  });
});

describe("每日預算", () => {
  it("config 解析：缺漏或不合法＝關閉", () => {
    expect(dailyBudget({ budget: { dailyUsd: 20 } })).toBe(20);
    expect(dailyBudget({})).toBeNull();
    expect(dailyBudget(null)).toBeNull();
    expect(dailyBudget({ budget: { dailyUsd: 0 } })).toBeNull();
    expect(dailyBudget({ budget: { dailyUsd: -5 } })).toBeNull();
    expect(dailyBudget({ budget: { dailyUsd: "20" } })).toBeNull();
    expect(dailyBudget({ budget: { dailyUsd: NaN } })).toBeNull();
  });
  it("等級：80% 橘、100% 紅", () => {
    expect(budgetLevel(15.9, 20)).toBe("ok");
    expect(budgetLevel(16, 20)).toBe("warn");
    expect(budgetLevel(19.99, 20)).toBe("warn");
    expect(budgetLevel(20, 20)).toBe("over");
    expect(budgetLevel(100, null)).toBe("ok");
    expect(budgetLevel(undefined, 20)).toBe("ok");
  });
  it("一天最多通知一次（含載入時已超標）", () => {
    expect(shouldAlertBudget(25, 20, null, "2026-10-12")).toBe(true);
    expect(shouldAlertBudget(25, 20, { date: "2026-10-12", cost: 21 }, "2026-10-12")).toBe(false);
    expect(shouldAlertBudget(30, 20, { date: "2026-10-12", cost: 21 }, "2026-10-12")).toBe(false);
    expect(shouldAlertBudget(19, 20, null, "2026-10-12")).toBe(false);
    expect(shouldAlertBudget(25, null, null, "2026-10-12")).toBe(false);
  });
  it("跨午夜：沒有新花費不重發，成本有變才發", () => {
    const last = { date: "2026-10-11", cost: 25 };
    expect(shouldAlertBudget(25, 20, last, "2026-10-12")).toBe(false);
    expect(shouldAlertBudget(25.5, 20, last, "2026-10-12")).toBe(true);
    // 昨天的大 session 走了、今天新的超標：數字比上次低也要發
    expect(shouldAlertBudget(15, 10, { date: "2026-10-11", cost: 60 }, "2026-10-12")).toBe(true);
  });
  it("parseBudgetAlert：JSON、舊版純日期、壞值", () => {
    expect(parseBudgetAlert('{"date":"2026-10-12","cost":25}')).toEqual({ date: "2026-10-12", cost: 25 });
    expect(parseBudgetAlert("2026-10-11")).toEqual({ date: "2026-10-11", cost: 0 });
    expect(parseBudgetAlert(null)).toBeNull();
    expect(parseBudgetAlert("garbage")).toBeNull();
    expect(parseBudgetAlert('{"date":1}')).toBeNull();
  });
  it("本地日期 key", () => {
    expect(localDateKey(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
  });
});

describe("等你處理佇列", () => {
  const MIN = 60_000;
  const w = (id: string, since: number, p: Partial<AgentState> = {}): AgentState =>
    agent({ id, state: "waiting", stateSince: since, ...p });

  it("只收 waiting，等最久的在前；缺 stateSince 退回 updatedAt", () => {
    const list = [
      w("claude:b", 2000),
      agent({ id: "claude:x", state: "working" }),
      w("claude:a", 1000),
      agent({ id: "claude:c", state: "waiting", updatedAt: 500 }),
    ];
    expect(waitingQueue(list).map((a) => a.id)).toEqual(["claude:c", "claude:a", "claude:b"]);
    expect(waitingQueue([agent({})])).toEqual([]);
  });
  it("5 分鐘門檻邊界", () => {
    const a = w("claude:a", 0);
    expect(isLongWait(a, WAIT_REMIND_MS - 1)).toBe(false);
    expect(isLongWait(a, WAIT_REMIND_MS)).toBe(true);
    expect(isLongWait(a, -5)).toBe(false);
  });
  it("文字", () => {
    expect(fmtWaited(w("claude:a", 0), 3 * MIN + 5000)).toBe("3 分");
    expect(waitReasonLabel(w("claude:a", 0, { waitingReason: "permission" }))).toBe("等你核准");
    expect(waitReasonLabel(w("claude:a", 0))).toBe("等你回覆");
  });
  it("滿門檻提醒一次，之後不再重複", () => {
    const a = w("claude:a", 0);
    let r = remindersDue([a], 4 * MIN, new Set());
    expect(r.due).toEqual([]);
    r = remindersDue([a], 5 * MIN, r.handled);
    expect(r.due.map((x) => x.id)).toEqual(["claude:a"]);
    r = remindersDue([a], 20 * MIN, r.handled);
    expect(r.due).toEqual([]);
  });
  it("載入時已超時的回合不提醒，但之後新回合會", () => {
    const old = w("claude:a", 0);
    let r = remindersDue([old], 30 * MIN, new Set(), true);
    expect(r.due).toEqual([]);
    r = remindersDue([old], 31 * MIN, r.handled);
    expect(r.due).toEqual([]);
    // 離開 waiting 後 handled 被清掉；新回合滿 5 分鐘再提醒
    r = remindersDue([agent({ id: "claude:a", state: "working" })], 32 * MIN, r.handled);
    expect(r.handled.size).toBe(0);
    const again = w("claude:a", 33 * MIN);
    r = remindersDue([again], 38 * MIN, r.handled);
    expect(r.due.length).toBe(1);
  });
  it("缺 stateSince 的 agent 不提醒（updatedAt 會一直變），但仍在佇列裡", () => {
    const noSince = agent({ id: "claude:n", state: "waiting", updatedAt: 0 });
    expect(waitingQueue([noSince]).length).toBe(1);
    let r = remindersDue([noSince], 20 * MIN, new Set());
    expect(r.due).toEqual([]);
    expect(r.handled.size).toBe(0);
    r = remindersDue([{ ...noSince, updatedAt: 21 * MIN }], 30 * MIN, r.handled);
    expect(r.due).toEqual([]);
  });
  it("離開 waiting 的不提醒；baseline 時未超時的回合之後仍會提醒", () => {
    const a = w("claude:a", 10 * MIN);
    let r = remindersDue([a], 11 * MIN, new Set(), true);
    r = remindersDue([a], 15 * MIN, r.handled);
    expect(r.due.length).toBe(1);
    expect(remindersDue([agent({ id: "claude:a", state: "idle" })], 99 * MIN, new Set()).due).toEqual([]);
  });
});

describe("多視窗逐則認領", () => {
  const A = "winA";
  const B = "winB";
  const claim = (by: string, ts: number, done?: boolean) => (done ? { by, ts, done } : { by, ts });

  it("兩個視窗對同一次轉換算出同一個 key（不依賴現在時間）", () => {
    const ag = agent({ id: "claude:a", state: "waiting", stateSince: 5000, waitingReason: "permission" });
    const copy = JSON.parse(JSON.stringify(ag));
    expect(alertKey("permission", ag)).toBe(alertKey("permission", copy));
    expect(alertKey("permission", ag)).not.toBe(alertKey("input", ag));
    expect(alertKey("input", ag)).not.toBe(alertKey("input", { ...ag, stateSince: 9000 }));
    expect(alertKey("reminder", ag)).toBe(alertKey("reminder", copy));
    expect(alertKey("context", ag)).toBe(alertKey("context", copy));
    expect(budgetKey("2026-10-12")).toBe("budget:2026-10-12");
    expect(claimStorageKey("k", "sound")).toBe(`${CLAIM_PREFIX}k:sound`);
  });
  it("context 不同等級是不同 key", () => {
    const high = agent({ id: "c", state: "working", stateSince: 1, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, contextTokens: 85, contextLimit: 100 } });
    const full = agent({ id: "c", state: "working", stateSince: 1, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, contextTokens: 97, contextLimit: 100 } });
    expect(alertKey("context", high)).toContain(":high:");
    expect(alertKey("context", full)).toContain(":full:");
  });
  it("沒紀錄／壞紀錄／過期 → 可認領；別人 done 且未過期 → 放棄；自己 → 可寫", () => {
    expect(claimDecision(null, 1000, A)).toBe("write");
    expect(parseClaim("oops")).toBeNull();
    expect(parseClaim('{"by":1,"ts":2}')).toBeNull();
    expect(claimDecision(claim(B, 1000, true), 1000 + CLAIM_TTL_MS, A)).toBe("skip");
    expect(claimDecision(claim(B, 1000, true), 1001 + CLAIM_TTL_MS, A)).toBe("write");
    expect(claimDecision(claim(B, 1000 + 10 * CLAIM_TTL_MS), 1000, A)).toBe("write");
    expect(claimDecision(claim(A, 1000), 2000, A)).toBe("write");
  });
  it("done 旗標會被解析並保留；done 的認領不會被接手", () => {
    expect(parseClaim('{"by":"x","ts":5,"done":true}')).toEqual({ by: "x", ts: 5, done: true });
    expect(parseClaim('{"by":"x","ts":5,"done":"yes"}')).toEqual({ by: "x", ts: 5 });
    expect(claimDecision(claim(B, 1000, true), 1000 + CLAIM_TAKEOVER_MS * 100, A)).toBe("skip");
  });
  it("別人剛認領還沒 done → 等；超過接手門檻仍沒 done → 接手", () => {
    expect(claimDecision(claim(B, 1000), 1000, A)).toBe("wait");
    expect(claimDecision(claim(B, 1000), 1000 + CLAIM_TAKEOVER_MS - 1, A)).toBe("wait");
    expect(claimDecision(claim(B, 1000), 1000 + CLAIM_TAKEOVER_MS, A)).toBe("write");
  });
  it("接手期間原認領者做完（done）→ 重讀變 skip，不重複；沒做完 → 接手並寫入，原認領者讀回失敗", () => {
    // B 認領後沒動靜；A 在寬限期內重讀，B 已 done
    expect(claimDecision(claim(B, 1000), 1100, A)).toBe("wait");
    expect(claimDecision(claim(B, 1000, true), 2900, A)).toBe("skip");
    // B 死了：A 接手，之後 B（若復活）讀回的是 A 的紀錄，不會輸出
    expect(claimDecision(claim(B, 1000), 1000 + CLAIM_TAKEOVER_MS + 10, A)).toBe("write");
    const afterTakeover = claim(A, 1000 + CLAIM_TAKEOVER_MS + 10);
    expect(claimConfirmed(afterTakeover, B)).toBe(false);
    expect(claimConfirmed(afterTakeover, A)).toBe(true);
    // A 接手後，第三個視窗看到 A 的未完成認領 → 等，而不是搶
    expect(claimDecision(afterTakeover, 1000 + CLAIM_TAKEOVER_MS + 20, "winC")).toBe("wait");
  });
  it("關閉視窗只丟掉自己未完成的認領", () => {
    expect(shouldDropOwnClaim(claim(A, 1), A)).toBe(true);
    expect(shouldDropOwnClaim(claim(A, 1, true), A)).toBe(false);
    expect(shouldDropOwnClaim(claim(B, 1), A)).toBe(false);
    expect(shouldDropOwnClaim(null, A)).toBe(false);
  });
  it("背景延遲：只有自己在背景而且別的視窗可見時才讓位", () => {
    const now = 100_000;
    const win = (id: string, visible: boolean, ts: number) => ({
      key: winStorageKey(id),
      raw: JSON.stringify({ visible, ts }),
    });
    expect(claimDelayMs(true, true)).toBe(HIDDEN_CLAIM_DELAY_MS);
    expect(claimDelayMs(true, false)).toBe(0);
    expect(claimDelayMs(false, true)).toBe(0);
    expect(othersVisible([win(B, true, now - 1000)], A, now)).toBe(true);
    expect(othersVisible([win(B, false, now - 1000)], A, now)).toBe(false);
    expect(othersVisible([win(B, true, now - WIN_STALE_MS - 1)], A, now)).toBe(false); // 心跳過期
    expect(othersVisible([win(A, true, now)], A, now)).toBe(false); // 自己不算
    expect(othersVisible([{ key: winStorageKey(B), raw: "x" }, { key: "aim.sound", raw: "1" }], A, now)).toBe(false);
    expect(othersVisible([], A, now)).toBe(false);
  });
  it("清掉壞掉或很久沒心跳的 aim.win 紀錄", () => {
    const now = 10 * CLAIM_TTL_MS;
    const keys = expiredWinKeys(
      [
        { key: `${WIN_PREFIX}old`, raw: JSON.stringify({ visible: true, ts: now - CLAIM_TTL_MS - 1 }) },
        { key: `${WIN_PREFIX}ok`, raw: JSON.stringify({ visible: false, ts: now - 1000 }) },
        { key: `${WIN_PREFIX}bad`, raw: "{" },
        { key: "aim.sound", raw: "0" },
      ],
      now,
    );
    expect(keys.sort()).toEqual([`${WIN_PREFIX}bad`, `${WIN_PREFIX}old`]);
  });
  it("同時認領：兩邊都讀到空而寫入，後寫的贏，讀回確認時恰好一個為真", () => {
    expect(claimDecision(null, 0, A)).toBe("write");
    expect(claimDecision(null, 0, B)).toBe("write");
    const stored = claim(B, 1); // B 後寫
    expect(claimConfirmed(stored, A)).toBe(false);
    expect(claimConfirmed(stored, B)).toBe(true);
    // 先寫的先被看到：後來的讀到就直接放棄，根本不寫
    expect(claimDecision(claim(A, 1, true), 50, B)).toBe("skip");
  });
  it("清掉過期與壞掉的認領紀錄，其他 key 不動", () => {
    const now = 10 * CLAIM_TTL_MS;
    const keys = expiredClaimKeys(
      [
        { key: `${CLAIM_PREFIX}old`, raw: JSON.stringify(claim(A, now - CLAIM_TTL_MS - 1)) },
        { key: `${CLAIM_PREFIX}fresh`, raw: JSON.stringify(claim(A, now - 1000)) },
        { key: `${CLAIM_PREFIX}bad`, raw: "x" },
        { key: "aim.sound", raw: "0" },
      ],
      now,
    );
    expect(keys.sort()).toEqual([`${CLAIM_PREFIX}bad`, `${CLAIM_PREFIX}old`]);
  });
  it("不能出聲的視窗不認領 sound；通知看開關與當下權限", () => {
    const base = { soundOn: true, audioRunning: true, notifyOn: true, permission: "granted" };
    expect(channelsFor(base)).toEqual(["sound", "notify"]);
    expect(channelsFor({ ...base, audioRunning: false })).toEqual(["notify"]);
    expect(channelsFor({ ...base, soundOn: false })).toEqual(["notify"]);
    expect(channelsFor({ ...base, permission: "default" })).toEqual(["sound"]);
    expect(channelsFor({ ...base, notifyOn: false, audioRunning: false })).toEqual([]);
  });
  it("設定同步：storage 事件更新開關，其他 key 不動，被清掉回預設", () => {
    expect(flagFromStorage({ key: "aim.sound", newValue: "0" }, "aim.sound", true)).toBe(false);
    expect(flagFromStorage({ key: "aim.sound", newValue: "1" }, "aim.sound", false)).toBe(true);
    expect(flagFromStorage({ key: "aim.notify", newValue: "0" }, "aim.sound", true)).toBeUndefined();
    expect(flagFromStorage({ key: "aim.sound", newValue: null }, "aim.sound", true)).toBe(true);
    expect(flagFromStorage({ key: null, newValue: null }, "aim.sound", true)).toBe(true);
  });
});