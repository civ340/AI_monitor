import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentState } from "@shared/types.js";
import {
  createLinePush,
  DEFAULT_SETTINGS,
  formatMessage,
  loadSettings,
  MAX_TEXT_LENGTH,
  parseSettings,
  projectName,
  readCredentials,
  selectDue,
  type FetchLike,
  type LinePushSettings,
} from "@server/linePush.js";

const TOKEN = "SECRET-TOKEN-abc123+/=xyz";
const TO = "U0123456789abcdef0123456789abcdef";
const ENV = { AIM_LINE_CHANNEL_TOKEN: TOKEN, AIM_LINE_TO: TO };
const MIN = 60_000;
const T0 = 1_800_000_000_000;

function agent(p: Partial<AgentState> & { id: string }): AgentState {
  return {
    kind: "resident",
    name: "Claude Code",
    state: "waiting",
    waitingReason: "permission",
    tasks: [],
    updatedAt: T0,
    stateSince: T0,
    ...p,
  };
}

type Call = { url: string; init: RequestInit };

function okFetch(status = 200): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return { status, ok: status >= 200 && status < 300, body: null };
    },
  };
}

function bodyText(c: Call): string {
  return (JSON.parse(c.init.body as string) as { messages: { text: string }[] }).messages[0]!.text;
}

function setup(opts: {
  agents: () => AgentState[];
  fetch?: FetchLike;
  settings?: Partial<LinePushSettings>;
  clock: { t: number };
  env?: Record<string, string | undefined>;
}) {
  const logs: string[] = [];
  const lp = createLinePush({
    agents: opts.agents,
    env: opts.env ?? ENV,
    settings: { ...DEFAULT_SETTINGS, ...opts.settings },
    fetch: opts.fetch,
    now: () => opts.clock.t,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  });
  return { lp, logs };
}

afterEach(() => vi.restoreAllMocks());

describe("設定與憑證", () => {
  it("parseSettings：不合法的值退回預設", () => {
    expect(parseSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings({ waitingMinutes: 0, includeProject: "yes", maxPerHour: 1.5 })).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings({ waitingMinutes: -3, maxPerHour: 1000 })).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings([1, 2])).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings({ waitingMinutes: 5, includeProject: true, maxPerHour: 2 })).toEqual({
      waitingMinutes: 5,
      includeProject: true,
      maxPerHour: 2,
    });
  });

  it("loadSettings：讀 linePush 區塊；檔案壞掉不丟例外", () => {
    const dir = mkdtempSync(join(tmpdir(), "linepush-"));
    const good = join(dir, "good.json");
    writeFileSync(good, JSON.stringify({ linePush: { waitingMinutes: 3 } }));
    expect(loadSettings(good)).toEqual({ ...DEFAULT_SETTINGS, waitingMinutes: 3 });
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ not json");
    expect(loadSettings(bad)).toEqual(DEFAULT_SETTINGS);
    expect(loadSettings(join(dir, "missing.json"))).toEqual(DEFAULT_SETTINGS);
  });

  it("readCredentials：缺任一個或格式不對 → 關閉，原因不含憑證", () => {
    expect(readCredentials({}).ok).toBe(false);
    expect(readCredentials({ AIM_LINE_CHANNEL_TOKEN: TOKEN }).ok).toBe(false);
    expect(readCredentials({ AIM_LINE_TO: TO }).ok).toBe(false);
    const crlf = readCredentials({ AIM_LINE_CHANNEL_TOKEN: "a\r\nX-Evil: 1", AIM_LINE_TO: TO });
    expect(crlf.ok).toBe(false);
    const badTo = readCredentials({ AIM_LINE_CHANNEL_TOKEN: TOKEN, AIM_LINE_TO: "someone@example.com" });
    expect(badTo.ok).toBe(false);
    if (!badTo.ok) {
      expect(badTo.reason).not.toContain(TOKEN);
      expect(badTo.reason).not.toContain("someone");
    }
    expect(readCredentials(ENV)).toEqual({ ok: true, creds: { token: TOKEN, to: TO } });
  });

  it("沒有環境變數 → 停用、只記一行 info、不會呼叫 fetch", async () => {
    const f = okFetch();
    const clock = { t: T0 + 60 * MIN };
    const { lp, logs } = setup({ agents: () => [agent({ id: "a" })], fetch: f.fetch, clock, env: {} });
    expect(lp.enabled).toBe(false);
    await lp.tick();
    expect(f.calls).toHaveLength(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("關閉");
  });
});

describe("selectDue（純函式）", () => {
  const s = { waitingMinutes: 10 };

  it("門檻邊界：差 1 ms 不推，剛好到就推", () => {
    const a = [agent({ id: "a" })];
    expect(selectDue(a, T0 + 10 * MIN - 1, s, new Set())).toHaveLength(0);
    expect(selectDue(a, T0 + 10 * MIN, s, new Set())).toHaveLength(1);
  });

  it("offline／working／沒有 stateSince 的不推", () => {
    const now = T0 + 60 * MIN;
    const a = [
      agent({ id: "off", state: "offline" }),
      agent({ id: "work", state: "working" }),
      agent({ id: "nosince", stateSince: undefined }),
    ];
    expect(selectDue(a, now, s, new Set())).toHaveLength(0);
  });
});

describe("createLinePush", () => {
  it("送到寫死的 LINE URL，帶 Bearer token 與 {to, messages}", async () => {
    const f = okFetch();
    const clock = { t: T0 + 10 * MIN };
    const { lp } = setup({ agents: () => [agent({ id: "a" })], fetch: f.fetch, clock });
    await lp.tick();
    expect(f.calls).toHaveLength(1);
    const c = f.calls[0]!;
    expect(c.url).toBe("https://api.line.me/v2/bot/message/push");
    expect(c.init.method).toBe("POST");
    expect(c.init.redirect).toBe("error");
    expect(c.init.signal).toBeInstanceOf(AbortSignal);
    expect((c.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    const body = JSON.parse(c.init.body as string) as { to: string; messages: { type: string; text: string }[] };
    expect(body.to).toBe(TO);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]!.type).toBe("text");
    expect(body.messages[0]!.text).toContain("Claude Code");
    expect(body.messages[0]!.text).toContain("等你核准權限");
    expect(body.messages[0]!.text).toContain("10 分鐘");
  });

  it("每段 waiting 只推一次；新的段落（stateSince 變了）會再推", async () => {
    const f = okFetch();
    const clock = { t: T0 + 10 * MIN };
    let list = [agent({ id: "a" })];
    const { lp } = setup({ agents: () => list, fetch: f.fetch, clock });
    await lp.tick();
    clock.t += MIN;
    await lp.tick();
    clock.t += 30 * MIN;
    await lp.tick();
    expect(f.calls).toHaveLength(1);

    // 回去工作，再進入新的一段 waiting
    list = [agent({ id: "a", state: "working", stateSince: clock.t })];
    await lp.tick();
    const since2 = clock.t + MIN;
    list = [agent({ id: "a", waitingReason: "input", stateSince: since2 })];
    clock.t = since2 + 9 * MIN;
    await lp.tick();
    expect(f.calls).toHaveLength(1);
    clock.t = since2 + 10 * MIN;
    await lp.tick();
    expect(f.calls).toHaveLength(2);
    expect(bodyText(f.calls[1]!)).toContain("等你回覆");
  });

  it("offline 的 agent 不推", async () => {
    const f = okFetch();
    const clock = { t: T0 + 60 * MIN };
    const { lp } = setup({ agents: () => [agent({ id: "a", state: "offline" })], fetch: f.fetch, clock });
    await lp.tick();
    expect(f.calls).toHaveLength(0);
  });

  it("同一次檢查有多個 agent 跨過門檻 → 合併成一則", async () => {
    const f = okFetch();
    const clock = { t: T0 + 15 * MIN };
    const list = [
      agent({ id: "a", name: "Claude Code" }),
      agent({ id: "b", name: "Codex", waitingReason: "input" }),
      agent({ id: "c", name: "Fresh", stateSince: T0 + 14 * MIN }),
    ];
    const { lp } = setup({ agents: () => list, fetch: f.fetch, clock });
    await lp.tick();
    expect(f.calls).toHaveLength(1);
    const text = bodyText(f.calls[0]!);
    expect(text).toContain("Claude Code");
    expect(text).toContain("Codex");
    expect(text).not.toContain("Fresh");
  });

  it("maxPerHour：滾動一小時的上限；被擋的段落之後空出額度時合併補送", async () => {
    const f = okFetch();
    const clock = { t: T0 };
    const list: AgentState[] = [];
    const { lp } = setup({ agents: () => list, fetch: f.fetch, clock, settings: { maxPerHour: 2, waitingMinutes: 1 } });

    // 三個 agent 依序跨過門檻，每個一則
    for (const id of ["a", "b", "c"]) {
      list.push(agent({ id, name: `agent-${id}`, stateSince: clock.t }));
      clock.t += MIN;
      await lp.tick();
    }
    expect(f.calls).toHaveLength(2);

    // 再來一個，仍在同一小時內 → 擋住
    list.push(agent({ id: "d", name: "agent-d", stateSince: clock.t }));
    clock.t += MIN;
    await lp.tick();
    expect(f.calls).toHaveLength(2);

    // 第一則送出滿一小時 → 空出一格，c 與 d 合併成一則
    clock.t = T0 + MIN + 60 * MIN;
    await lp.tick();
    expect(f.calls).toHaveLength(3);
    const text = bodyText(f.calls[2]!);
    expect(text).toContain("agent-c");
    expect(text).toContain("agent-d");
    expect(text).not.toContain("agent-a");
  });

  it("401 → 本次執行停用，只記一次", async () => {
    const f = okFetch(401);
    const clock = { t: T0 + 10 * MIN };
    const list = [agent({ id: "a" })];
    const { lp, logs } = setup({ agents: () => list, fetch: f.fetch, clock });
    await lp.tick();
    list.push(agent({ id: "b", stateSince: T0 + MIN }));
    clock.t += 10 * MIN;
    await lp.tick();
    expect(f.calls).toHaveLength(1);
    expect(logs.filter((l) => l.includes("401"))).toHaveLength(1);
  });

  it("429／5xx → 丟掉不重試（同一段不會每 30 秒再送）", async () => {
    for (const status of [429, 500, 503]) {
      const f = okFetch(status);
      const clock = { t: T0 + 10 * MIN };
      const { lp } = setup({ agents: () => [agent({ id: "a" })], fetch: f.fetch, clock });
      await lp.tick();
      clock.t += 30_000;
      await lp.tick();
      expect(f.calls).toHaveLength(1);
    }
  });

  it("fetch reject／逾時不往外丟", async () => {
    const clock = { t: T0 + 10 * MIN };
    for (const err of [new TypeError("fetch failed"), new DOMException("timed out", "TimeoutError"), "weird"]) {
      const { lp, logs } = setup({
        agents: () => [agent({ id: "a" })],
        fetch: () => Promise.reject(err),
        clock,
      });
      await expect(lp.tick()).resolves.toBeUndefined();
      expect(logs.some((l) => l.includes("送出失敗"))).toBe(true);
    }
  });

  it("agent 來源本身丟例外也不往外丟", async () => {
    const clock = { t: T0 };
    const { lp } = setup({
      agents: () => {
        throw new Error("boom");
      },
      fetch: okFetch().fetch,
      clock,
    });
    await expect(lp.tick()).resolves.toBeUndefined();
  });

  it("token 絕不出現在 console 輸出或例外中（包括錯誤訊息夾帶 token 的情況）", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const clock = { t: T0 + 10 * MIN };
    const leaky = new Error(`request failed: Authorization: Bearer ${TOKEN}`);
    (leaky as Error & { cause?: unknown }).cause = { headers: { authorization: `Bearer ${TOKEN}` } };
    const fetches: FetchLike[] = [
      () => Promise.reject(leaky),
      okFetch(401).fetch,
      okFetch(500).fetch,
      okFetch(200).fetch,
    ];
    for (const fetch of fetches) {
      // 不注入 log → 走預設的 console
      const lp = createLinePush({
        agents: () => [agent({ id: "a" })],
        env: ENV,
        settings: DEFAULT_SETTINGS,
        fetch,
        now: () => clock.t,
      });
      await expect(lp.tick()).resolves.toBeUndefined();
      expect(JSON.stringify(lp)).not.toContain(TOKEN);
    }
    // 停用路徑（格式不對）也不能回顯
    createLinePush({ agents: () => [], env: { AIM_LINE_CHANNEL_TOKEN: TOKEN, AIM_LINE_TO: "bad" } });

    const printed = spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" "))).join("\n");
    expect(printed.length).toBeGreaterThan(0);
    expect(printed).not.toContain(TOKEN);
    expect(printed).not.toContain(TO);
    expect(printed).not.toContain("request failed");
  });

  it("start/stop：stop 之後 tick 不再送", async () => {
    const f = okFetch();
    const clock = { t: T0 + 10 * MIN };
    const { lp } = setup({ agents: () => [agent({ id: "a" })], fetch: f.fetch, clock });
    lp.start();
    lp.stop();
    await lp.tick();
    expect(f.calls).toHaveLength(0);
  });
});

describe("formatMessage：白名單內容", () => {
  const now = T0 + 12 * MIN;
  const ep = {
    key: "k",
    name: "Claude Code",
    reason: "permission" as const,
    since: T0,
    cwd: "C:\\Users\\me\\secret-client\\AI_monitor",
  };

  it("includeProject 關：不含任何路徑片段", () => {
    const text = formatMessage([ep], now, { includeProject: false });
    expect(text).toContain("Claude Code");
    expect(text).toContain("12 分鐘");
    expect(text).not.toContain("AI_monitor");
    expect(text).not.toContain("secret-client");
    expect(text).not.toContain("Users");
  });

  it("includeProject 開：只帶資料夾名，不帶完整路徑", () => {
    const text = formatMessage([ep], now, { includeProject: true });
    expect(text).toContain("（AI_monitor）");
    expect(text).not.toContain("secret-client");
    expect(text).not.toContain("\\");
    expect(projectName("/home/me/proj/")).toBe("proj");
    expect(projectName("C:\\")).toBeUndefined();
    expect(projectName(undefined)).toBeUndefined();
  });

  it("不會帶 detail／error／tasks（即使 agent 上有）", async () => {
    const f = okFetch();
    const clock = { t: T0 + 10 * MIN };
    const a = agent({
      id: "a",
      detail: "PROMPT-TEXT",
      error: "ERROR-TEXT",
      tasks: [{ id: "t", subject: "TASK-SUBJECT", status: "in_progress", progress: 0 }],
      cwd: "/home/me/FULL/PATH",
    });
    const { lp } = setup({ agents: () => [a], fetch: f.fetch, clock, settings: { includeProject: true } });
    await lp.tick();
    const raw = f.calls[0]!.init.body as string;
    for (const s of ["PROMPT-TEXT", "ERROR-TEXT", "TASK-SUBJECT", "FULL", "/home"]) expect(raw).not.toContain(s);
    expect(raw).toContain("PATH");
  });

  it("控制字元被清掉、名稱與總長有上限", () => {
    const evil = { ...ep, name: "Evil\n・Fake line\u0007" + "x".repeat(200) };
    const text = formatMessage([evil], now, { includeProject: false });
    expect(text.split("\n")).toHaveLength(2);
    const many = Array.from({ length: 50 }, (_, i) => ({ ...ep, key: String(i), name: "n".repeat(100) }));
    const big = formatMessage(many, now, { includeProject: true });
    expect(big.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH);
    expect(big).toContain("還有 40 個");
  });
});
