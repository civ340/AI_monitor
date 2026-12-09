import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentState, ProjectUsage } from "@shared/types.js";
import { recentDates } from "@server/history.js";
import { projectKey, UsageLedger, USAGE_RETENTION_DAYS } from "@server/usageLedger.js";
import { projectRows, projectTotals } from "../web/src/logic/projects";

const H = 3_600_000;
const D1 = new Date("2026-10-05T00:00:00").getTime();

const ag = (id: string, input: number, cost: number, cwd?: string): AgentState => ({
  id,
  kind: "resident",
  name: "n",
  state: "idle",
  tasks: [],
  updatedAt: 0,
  ...(cwd !== undefined ? { cwd } : {}),
  usage: { inputTokens: input, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: cost },
});

describe("projectKey", () => {
  it("Windows 路徑不分大小寫、斜線統一、去結尾斜線；POSIX 保留大小寫", () => {
    expect(projectKey("C:\\Lab\\AI_monitor\\")).toBe("c:/lab/ai_monitor");
    expect(projectKey("c:/lab/ai_monitor")).toBe("c:/lab/ai_monitor");
    expect(projectKey("C:\\")).toBe("c:/");
    expect(projectKey("/home/Me/Proj/")).toBe("/home/Me/Proj");
    expect(projectKey("/")).toBe("/");
  });
});

describe("recentDates", () => {
  it("含今天、舊→新", () => {
    expect(recentDates(3, D1 + 5 * H)).toEqual(["2026-10-03", "2026-10-04", "2026-10-05"]);
    expect(recentDates(1, D1 + 23 * H)).toEqual(["2026-10-05"]);
  });
});

describe("UsageLedger.projectUsage", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("依 cwd 加總、同資料夾不同寫法歸一組、成本高的在前、不明的最後", () => {
    const l = new UsageLedger(null);
    l.observe([ag("a", 0, 0, "C:\\lab\\X"), ag("b", 0, 0, "c:/lab/x/"), ag("c", 0, 0, "C:\\lab\\Y"), ag("old", 0, 0)], D1 + H);
    l.observe([ag("a", 100, 1, "C:\\lab\\X"), ag("b", 50, 2, "c:/lab/x/"), ag("c", 10, 5, "C:\\lab\\Y"), ag("old", 1, 9)], D1 + 2 * H);
    const rows = l.projectUsage(["2026-10-05"]);
    expect(rows.map((r) => [r.cwd, r.sessions, r.usage.costUsd])).toEqual([
      ["C:\\lab\\Y", 1, 5],
      ["C:\\lab\\X", 2, 3],
      [undefined, 1, 9],
    ]);
    expect(rows[1]!.usage.inputTokens).toBe(150);
  });

  it("跨多天：同一個 agent 只算一個 session；不在範圍內的日子不算", () => {
    const l = new UsageLedger(null);
    l.observe([ag("a", 0, 0, "/p")], D1 + H);
    l.observe([ag("a", 100, 1, "/p")], D1 + 2 * H);
    l.observe([ag("a", 300, 4, "/p")], D1 + 26 * H);
    expect(l.projectUsage(["2026-10-05", "2026-10-06"])).toEqual([
      { cwd: "/p", sessions: 1, usage: { inputTokens: 300, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 4 } },
    ]);
    expect(l.projectUsage(["2026-10-06"])[0]!.usage.costUsd).toBe(3);
    expect(l.projectUsage(["2026-10-01"])).toEqual([]);
    expect(l.sessionCount(["2026-10-01"])).toBe(0);
  });

  it("session 中途換專案：之前的日子仍算在當時的專案，之後的算新專案；存檔重載後一樣", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-proj-"));
    const file = join(dir, "u.json");
    const l = new UsageLedger(file);
    l.observe([ag("a", 0, 0, "/A")], D1 + H);
    l.observe([ag("a", 100, 2, "/A")], D1 + 2 * H);
    l.observe([ag("a", 300, 5, "/B")], D1 + 26 * H);
    const both = ["2026-10-05", "2026-10-06"];
    const check = (x: UsageLedger): void => {
      expect(x.projectUsage(both).map((r) => [r.cwd, r.sessions, r.usage.costUsd])).toEqual([
        ["/B", 1, 3],
        ["/A", 1, 2],
      ]);
      // 兩列各算一個 session，但其實只有一個
      expect(x.sessionCount(both)).toBe(1);
    };
    check(l);
    l.save(D1 + 26 * H);
    check(new UsageLedger(file));
  });

  it("同一天中途換專案：換之前的算 A、之後的算 B（Codex review 指出的情境）", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-proj-"));
    const file = join(dir, "u.json");
    const l = new UsageLedger(file);
    l.observe([ag("a", 0, 0, "/A")], D1 + H);
    l.observe([ag("a", 100, 2, "/A")], D1 + 2 * H);
    l.observe([ag("a", 160, 2.5, "/B")], D1 + 3 * H);
    l.observe([ag("a", 200, 3.5, "/B")], D1 + 4 * H);
    const check = (x: UsageLedger): void => {
      const rows = x.projectUsage(["2026-10-05"]);
      expect(rows.map((r) => [r.cwd, r.sessions, r.usage.inputTokens, +r.usage.costUsd.toFixed(6)])).toEqual([
        ["/A", 1, 100, 2],
        ["/B", 1, 100, 1.5],
      ]);
      expect(x.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 200, costUsd: 3.5 });
    };
    check(l);
    l.save(D1 + 4 * H);
    check(new UsageLedger(file));
  });

  it("當時沒有 cwd 的那段用量退回最後的 cwd，有 cwd 的照實歸屬", () => {
    const l = new UsageLedger(null);
    l.observe([ag("a", 0, 0)], D1 + H);
    l.observe([ag("a", 50, 1)], D1 + 2 * H);
    l.observe([ag("a", 80, 1.5, "/C")], D1 + 3 * H);
    expect(l.projectUsage(["2026-10-05"]).map((r) => [r.cwd, r.usage.inputTokens, r.usage.costUsd])).toEqual([["/C", 80, 1.5]]);
  });

  it("沒有逐筆專案紀錄（dayProj）的舊帳本退回 agent 最後的 cwd", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-proj-"));
    const file = join(dir, "u.json");
    await writeFile(
      file,
      JSON.stringify({ version: 1, days: { "2026-10-05": { a: [10, 0, 0, 0, 1] } }, seen: {}, cwds: { a: "/legacy" } }),
    );
    expect(new UsageLedger(file).projectUsage(["2026-10-05"])).toEqual([
      { cwd: "/legacy", sessions: 1, usage: { inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 1 } },
    ]);
  });

  it("cwd 存檔、重新載入後還在；控制字元或過長的 cwd 不記；壞掉的 cwds 欄位被忽略", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-proj-"));
    const file = join(dir, "u.json");
    const l = new UsageLedger(file);
    l.observe([ag("a", 0, 0, "/p"), ag("bad", 0, 0, "/x\n/y"), ag("long", 0, 0, "/" + "z".repeat(2000))], D1 + H);
    l.observe([ag("a", 10, 1, "/p"), ag("bad", 10, 1, "/x\n/y"), ag("long", 10, 1, "/" + "z".repeat(2000))], D1 + 2 * H);
    l.save(D1 + 2 * H);
    const raw = JSON.parse(await readFile(file, "utf8")) as { cwds: Record<string, string> };
    expect(raw.cwds).toEqual({ a: "/p" });
    const again = new UsageLedger(file);
    expect(again.projectUsage(["2026-10-05"]).find((r) => r.cwd === "/p")?.usage.costUsd).toBe(1);
  });

  it("prune 時一併清掉用不到的 cwd 對照", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-proj-"));
    const file = join(dir, "u.json");
    const l = new UsageLedger(file);
    l.observe([ag("a", 0, 0, "/p")], D1 + H);
    l.observe([ag("a", 10, 1, "/p")], D1 + 2 * H);
    const later = D1 + (USAGE_RETENTION_DAYS + 5) * 24 * H;
    l.observe([ag("z", 0, 0, "/q")], later);
    l.save(later);
    const raw = JSON.parse(await readFile(file, "utf8")) as { cwds: Record<string, string> };
    expect(raw.cwds).toEqual({ z: "/q" });
  });
});

describe("projectRows（前端顯示）", () => {
  const u = (cost: number, tok = 0) => ({ inputTokens: tok, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: cost });

  it("同名資料夾加上一層區分；不明的列有說明；占比加總", () => {
    const list: ProjectUsage[] = [
      { cwd: "C:\\a\\app", sessions: 2, usage: u(6, 100) },
      { cwd: "D:\\b\\APP", sessions: 1, usage: u(3) },
      { cwd: "/home/me/tool", sessions: 1, usage: u(1) },
      { sessions: 1, usage: u(0) },
    ];
    const rows = projectRows(list);
    expect(rows.map((r) => r.label)).toEqual(["a/app", "b/APP", "tool", "（不明）"]);
    expect(rows.map((r) => r.sharePct)).toEqual([60, 30, 10, 0]);
    expect(rows[0]!.title).toBe("C:\\a\\app");
    expect(rows[3]!.title).toContain("之前的紀錄");
    // session 用後端去重的總數，專案數不含「不明」
    expect(projectTotals(rows, 3)).toEqual({ projects: 3, sessions: 3, tokens: 100, costUsd: 10 });
  });

  it("總成本 0 時占比都是 0；磁碟根目錄顯示完整路徑", () => {
    const rows = projectRows([{ cwd: "C:\\", sessions: 1, usage: u(0, 5) }]);
    expect(rows[0]).toMatchObject({ label: "C:\\", sharePct: 0, tokens: 5 });
  });
});
