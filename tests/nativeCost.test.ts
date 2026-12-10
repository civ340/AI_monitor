import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentState } from "@shared/types.js";
import { isNativeStale, pruneNativeCost, readNativeCost } from "@server/nativeCost.js";
import { NATIVE_REBASE_MS, UsageLedger } from "@server/usageLedger.js";

const costUrl = new URL("../hooks/statusline-cost.mjs", import.meta.url);
const slUrl = new URL("../hooks/statusline.mjs", import.meta.url);
const SID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";

type CostMod = { parseStatusInput: (t: string) => { sessionId: string; costUsd: number } | null };
type Transformed = { settings: Record<string, any>; action: string; from?: string; to?: string };
type SlMod = {
  wrapParts: (p?: string) => { prefix: string; suffix: string };
  transform: (s: unknown, mode: "install" | "uninstall", p?: string) => Transformed;
  applyToFile: (o: { mode: "install" | "uninstall"; settingsPath: string; dryRun?: boolean; scriptPath?: string; now?: Date }) => Transformed & { wrote: boolean; backup: string | null };
};

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("statusline-cost.mjs parseStatusInput", () => {
  it("取 session_id 與 cost.total_cost_usd", async () => {
    const m = (await import(/* @vite-ignore */ costUrl.href)) as CostMod;
    const input = JSON.stringify({ session_id: SID.toUpperCase(), model: { id: "claude-opus-5-5" }, cost: { total_cost_usd: 1.23 } });
    expect(m.parseStatusInput(input)).toEqual({ sessionId: SID, costUsd: 1.23 });
  });

  it("不合法的 session_id、成本、或 Bedrock／Vertex 模型一律略過", async () => {
    const m = (await import(/* @vite-ignore */ costUrl.href)) as CostMod;
    const p = (o: unknown): unknown => m.parseStatusInput(JSON.stringify(o));
    expect(p({ session_id: "../../etc", cost: { total_cost_usd: 1 } })).toBeNull();
    expect(p({ session_id: SID, cost: { total_cost_usd: -1 } })).toBeNull();
    expect(p({ session_id: SID, cost: { total_cost_usd: "1" } })).toBeNull();
    expect(p({ session_id: SID })).toBeNull();
    expect(p({ session_id: SID, model: { id: "us.anthropic.claude-opus-4" }, cost: { total_cost_usd: 1 } })).toBeNull();
    expect(p({ session_id: SID, model: { id: "claude-opus-4@20250101" }, cost: { total_cost_usd: 1 } })).toBeNull();
    expect(m.parseStatusInput("not json")).toBeNull();
  });

  it("直接執行：從 stdin 寫出 .data/native-cost/<sid>.json，壞輸入安靜結束", async () => {
    // 複製到暫存目錄執行：腳本寫的是「自己旁邊的 ../.data」，不能寫進 server 正在讀的真目錄
    const { script, out } = await sandboxScript();
    const r = spawnSync(process.execPath, [script], { input: JSON.stringify({ session_id: SID, cost: { total_cost_usd: 0.5 } }) });
    expect(r.status).toBe(0);
    const saved = JSON.parse(readFileSync(out, "utf8"));
    expect(saved).toMatchObject({ v: 1, costUsd: 0.5 });
    const bad = spawnSync(process.execPath, [script], { input: "garbage" });
    expect(bad.status).toBe(0);
    expect(bad.stdout.length).toBe(0);
  });
});

/** 把 statusline-cost.mjs 複製到 <tmp>/hooks/，回傳腳本路徑與它會寫出的檔案路徑 */
async function sandboxScript(): Promise<{ script: string; out: string }> {
  dir = await mkdtemp(join(tmpdir(), "aim-nc-"));
  mkdirSync(join(dir, "hooks"));
  const script = join(dir, "hooks", "statusline-cost.mjs");
  copyFileSync(fileURLToPath(costUrl), script);
  return { script, out: join(dir, ".data", "native-cost", `${SID}.json`) };
}

describe("server/nativeCost", () => {
  it("讀得到合法檔；不合法內容或非 UUID 回 undefined", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-nc-"));
    await writeFile(join(dir, `${SID}.json`), JSON.stringify({ v: 1, costUsd: 2.5, ts: 1 }));
    expect(await readNativeCost(SID.toUpperCase(), dir)).toEqual({ costUsd: 2.5, ts: 1 });
    await writeFile(join(dir, `${SID}.json`), JSON.stringify({ v: 1, costUsd: -1, ts: 1 }));
    expect(await readNativeCost(SID, dir)).toBeUndefined();
    await writeFile(join(dir, `${SID}.json`), JSON.stringify({ v: 1, costUsd: 1 }));
    expect(await readNativeCost(SID, dir)).toBeUndefined();
    await writeFile(join(dir, `${SID}.json`), "{");
    expect(await readNativeCost(SID, dir)).toBeUndefined();
    expect(await readNativeCost("../x", dir)).toBeUndefined();
  });

  it("prune 只清掉太舊的檔；.tmp 殘檔一小時就清", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-nc-"));
    await writeFile(join(dir, "old.json"), "{}");
    await writeFile(join(dir, "new.json"), "{}");
    await writeFile(join(dir, "keep.txt"), "x");
    await writeFile(join(dir, "a.json.1.tmp"), "{");
    await writeFile(join(dir, "b.json.2.tmp"), "{");
    const old = new Date(Date.now() - 30 * 24 * 3600_000);
    const twoHours = new Date(Date.now() - 2 * 3600_000);
    await utimes(join(dir, "old.json"), old, old);
    await utimes(join(dir, "keep.txt"), old, old);
    await utimes(join(dir, "a.json.1.tmp"), twoHours, twoHours);
    pruneNativeCost(Date.now(), dir);
    expect((await readdir(dir)).sort()).toEqual(["b.json.2.tmp", "keep.txt", "new.json"]);
  });

  it("transcript 比原生成本新超過 5 分鐘＝過時（旁路沒在跑）", () => {
    const n = { costUsd: 1, ts: 1_000_000 };
    expect(isNativeStale(n, undefined)).toBe(false);
    expect(isNativeStale(n, n.ts + 60_000)).toBe(false);
    expect(isNativeStale(n, n.ts - 3_600_000)).toBe(false);
    expect(isNativeStale(n, n.ts + 6 * 60_000)).toBe(true);
  });
});

describe("UsageLedger 成本來源切換", () => {
  const ag = (input: number, cost: number, native: boolean): AgentState => ({
    id: "a",
    kind: "resident",
    name: "n",
    state: "idle",
    tasks: [],
    updatedAt: 0,
    usage: { inputTokens: input, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: cost, ...(native ? { costSource: "native" as const } : {}) },
  });
  const T = new Date("2026-10-05T01:00:00").getTime();

  it("估算 → 原生（數字變大）：成本增量記 0、token 照算；之後原生值照常相減", () => {
    const l = new UsageLedger(null);
    l.observe([ag(100, 5, false)], T);
    l.observe([ag(200, 9, true)], T + 1000);
    expect(l.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 100, costUsd: 0 });
    l.observe([ag(300, 10, true)], T + 2000);
    expect(l.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 200, costUsd: 1 });
  });

  it("估算 → 原生（數字變小）不當成重啟：token 增量保留", () => {
    const l = new UsageLedger(null);
    l.observe([ag(100, 5, false)], T);
    l.observe([ag(200, 3, true)], T + 1000);
    expect(l.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 100, costUsd: 0 });
  });

  it("原生 → 估算（旁路停了）也只換基準", () => {
    const l = new UsageLedger(null);
    l.observe([ag(100, 3, true)], T);
    l.observe([ag(150, 8, false)], T + 1000);
    l.observe([ag(160, 8.5, false)], T + 2000);
    expect(l.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 60, costUsd: 0.5 });
  });

  it("來源記在帳本檔，重新載入後仍判斷得出切換", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-nc-"));
    const f = join(dir, "u.json");
    const l = new UsageLedger(f);
    l.observe([ag(100, 3, true)], T);
    l.save(T);
    const l2 = new UsageLedger(f);
    l2.observe([ag(110, 7, false)], T + 1000);
    expect(l2.dailyUsage("2026-10-05")).toMatchObject({ inputTokens: 10, costUsd: 0 });
    expect(JSON.parse(await readFile(f, "utf8")).seen.a.native).toBe(true);
  });
});

describe("UsageLedger 原生成本高水位", () => {
  const ag = (input: number, cost: number): AgentState => ({
    id: "a",
    kind: "resident",
    name: "n",
    state: "idle",
    tasks: [],
    updatedAt: 0,
    usage: { inputTokens: input, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: cost, costSource: "native" },
  });
  const T = new Date("2026-10-05T01:00:00").getTime();
  const D = "2026-10-05";
  const run = (seq: [number, number, number][]): UsageLedger => {
    const l = new UsageLedger(null);
    for (const [t, input, cost] of seq) l.observe([ag(input, cost)], T + t);
    return l;
  };

  it("兩個 process 交替寫同一個 session（忽高忽低）：只算超過高水位的部分，不會多算", () => {
    const l = run([[0, 100, 3], [1000, 110, 0.5], [2000, 120, 3.1], [3000, 130, 0.6], [4000, 140, 3.2]]);
    expect(l.dailyUsage(D)!.costUsd).toBeCloseTo(0.2);
    expect(l.dailyUsage(D)!.inputTokens).toBe(40);
  });

  it("寫入順序顛倒（舊值後寫）：不重複算", () => {
    const l = run([[0, 100, 1], [1000, 100, 1.1], [2000, 100, 1.0], [3000, 100, 1.2]]);
    expect(l.dailyUsage(D)!.costUsd).toBeCloseTo(0.2);
  });

  it("resume 後從 0 重算：持續低於高水位滿 NATIVE_REBASE_MS 才改基準，之後照常累計", () => {
    const l = run([
      [0, 100, 5],
      [1000, 110, 0.1],
      [1000 + NATIVE_REBASE_MS - 1, 120, 0.4],
      [1000 + NATIVE_REBASE_MS, 130, 0.5],
      [2000 + NATIVE_REBASE_MS, 140, 0.9],
    ]);
    // 改基準前（0.1→0.5）少算；改基準後 0.5→0.9 照算
    expect(l.dailyUsage(D)!.costUsd).toBeCloseTo(0.4);
    expect(l.dailyUsage(D)!.inputTokens).toBe(40);
  });

  it("低點期間又回到高水位以上：低點作廢、只算超過的部分", () => {
    const l = run([[0, 100, 5], [1000, 100, 0.1], [NATIVE_REBASE_MS / 2, 100, 5.5], [NATIVE_REBASE_MS + 2000, 100, 0.2], [NATIVE_REBASE_MS + 3000, 100, 5.6]]);
    expect(l.dailyUsage(D)!.costUsd).toBeCloseTo(0.6);
  });

  it("改基準後原本較高的 process 又回來：只算超過舊高水位的部分，不把兩者差額算成花費", () => {
    const l = run([
      [0, 100, 40],
      [1000, 110, 0.5],
      [1000 + NATIVE_REBASE_MS, 120, 1],
      [2000 + NATIVE_REBASE_MS, 130, 40.2],
    ]);
    // B 改基準後 0.5→1 不算（改基準那次只換基準）；A 回來只算 40→40.2
    expect(l.dailyUsage(D)!.costUsd).toBeCloseTo(0.2);
  });

  it("改基準後新 process 自己慢慢漲過舊高水位：照常累計，跨過那一步最多少算一點", () => {
    const l = run([
      [0, 100, 5],
      [1000, 110, 0.1],
      [1000 + NATIVE_REBASE_MS, 120, 0.5],
      [2000 + NATIVE_REBASE_MS, 130, 4.9],
      [3000 + NATIVE_REBASE_MS, 140, 5.3],
      [4000 + NATIVE_REBASE_MS, 150, 6],
    ]);
    // 0.5→4.9 算 4.4；跨過舊高水位 5 那步只算 5→5.3＝0.3（少算 0.1）；5.3→6 算 0.7
    expect(l.dailyUsage(D)!.costUsd).toBeCloseTo(5.4);
  });

  it("改基準後原本的 process 回來、再收到它晚到的舊值：不把兩個 process 的差額算成花費", () => {
    const R = NATIVE_REBASE_MS;
    const l = run([
      [0, 100, 40], // A
      [1000, 101, 0], // B 接手
      [1000 + R, 102, 1], // B 改基準（水位 [40]）
      [2000 + R, 103, 2], // B +1
      [3000 + R, 104, 41], // A 回來 +1（水位 40→41）
      [3300 + R, 105, 40.5], // A 較舊的寫入晚到：不算
      [4000 + R, 106, 2.1], // B：低於高水位 41，這段少算
    ]);
    // B 1→2 + A 40→41；B 2→2.1 低於高水位不算（少算 0.1），重點是 40.5 那筆沒有被算成 38.5
    expect(l.dailyUsage(D)!.costUsd).toBeCloseTo(2);
  });

  it("舊高水位存進帳本檔：重新載入後原本的 process 回來也不重複算", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-nc-"));
    const f = join(dir, "u.json");
    const l = new UsageLedger(f);
    l.observe([ag(100, 40)], T);
    l.observe([ag(110, 0.5)], T + 1000);
    l.observe([ag(120, 1)], T + 1000 + NATIVE_REBASE_MS);
    l.save(T + 1000 + NATIVE_REBASE_MS);
    expect(JSON.parse(await readFile(f, "utf8")).seen.a.hw).toBe(40);
    const l2 = new UsageLedger(f);
    l2.observe([ag(130, 40.2)], T + 2000 + NATIVE_REBASE_MS);
    expect(l2.dailyUsage(D)!.costUsd).toBeCloseTo(0.2);
  });

  it("低點紀錄存進帳本檔，重新載入後計時不中斷", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-nc-"));
    const f = join(dir, "u.json");
    const l = new UsageLedger(f);
    l.observe([ag(100, 5)], T);
    l.observe([ag(100, 0.1)], T + 1000);
    l.save(T + 1000);
    expect(JSON.parse(await readFile(f, "utf8")).seen.a.low).toEqual([0.1, T + 1000]);
    const l2 = new UsageLedger(f);
    l2.observe([ag(100, 0.3)], T + 1000 + NATIVE_REBASE_MS);
    l2.observe([ag(100, 0.8)], T + 2000 + NATIVE_REBASE_MS);
    expect(l2.dailyUsage(D)!.costUsd).toBeCloseTo(0.5);
  });
});

describe("statusline.mjs 參數", () => {
  it("--settings=<path> 跟 --settings <path> 一樣可用；--settings= 沒給路徑會報錯", async () => {
    const m = (await import(/* @vite-ignore */ slUrl.href)) as { main: (argv: string[], io: object) => number };
    dir = await mkdtemp(join(tmpdir(), "aim-sl-"));
    const f = join(dir, "settings.json");
    await writeFile(f, JSON.stringify({ model: "opus", statusLine: { type: "command", command: "node x.js" } }));
    const errs: string[] = [];
    const io = { log: () => {}, error: (s: string) => errs.push(s), env: {} };
    expect(m.main(["install", "--dry-run", `--settings=${f}`], io)).toBe(0);
    expect(m.main(["install", "--dry-run", "--settings", f], io)).toBe(0);
    expect(errs).toEqual([]);
    expect(m.main(["install", "--dry-run", "--settings="], io)).toBe(2);
  });
});

describe("statusline.mjs 包裝 statusLine.command", () => {
  const P = "C:/lab/AI_monitor/hooks/statusline-cost.mjs";
  const ORIG = `node "x/index.js" --extra-cmd 'y' # 註解`;
  const base = () => ({ model: "opus", statusLine: { type: "command", command: ORIG, padding: 0 } });

  it("install 包裝、再 install 不重複、uninstall 還原成一模一樣", async () => {
    const m = (await import(/* @vite-ignore */ slUrl.href)) as SlMod;
    const a = m.transform(base(), "install", P);
    expect(a.action).toBe("wrap");
    expect(a.settings.statusLine.command).toContain(ORIG);
    expect(a.settings.statusLine.padding).toBe(0);
    expect(m.transform(a.settings, "install", P).action).toBe("present");
    const b = m.transform(a.settings, "uninstall", P);
    expect(b.action).toBe("unwrap");
    expect(b.settings).toEqual(base());
    expect(m.transform(base(), "uninstall", P).action).toBe("absent");
  });

  it("沒有 statusLine、或被別的路徑包裝過 → 丟錯", async () => {
    const m = (await import(/* @vite-ignore */ slUrl.href)) as SlMod;
    expect(() => m.transform({}, "install", P)).toThrow(/statusLine/);
    const other = m.transform(base(), "install", "D:/old/hooks/statusline-cost.mjs").settings;
    expect(() => m.transform(other, "install", P)).toThrow(/另一個路徑/);
    // 認得出是包裝、但不是我們的：uninstall 也要拒絕，不能回「沒有旁路」讓人以為已經卸載
    expect(() => m.transform(other, "uninstall", P)).toThrow(/另一個路徑/);
    expect(() => m.wrapParts('C:/a"b/statusline-cost.mjs')).toThrow();
  });

  it("包裝被手動改過結尾 → install／uninstall 都拒絕", async () => {
    const m = (await import(/* @vite-ignore */ slUrl.href)) as SlMod;
    const wrapped = m.transform(base(), "install", P).settings;
    const edited = { ...wrapped, statusLine: { ...wrapped.statusLine, command: wrapped.statusLine.command + "; echo hi" } };
    expect(() => m.transform(edited, "uninstall", P)).toThrow(/手動修改/);
    expect(() => m.transform(edited, "install", P)).toThrow(/手動修改/);
  });

  it.runIf(process.platform === "win32")("Windows：路徑大小寫不同仍認得是同一個包裝", async () => {
    const m = (await import(/* @vite-ignore */ slUrl.href)) as SlMod;
    const wrapped = m.transform(base(), "install", P).settings;
    const lower = P.toLowerCase();
    expect(m.transform(wrapped, "install", lower).action).toBe("present");
    const back = m.transform(wrapped, "uninstall", lower);
    expect(back.action).toBe("unwrap");
    expect(back.settings).toEqual(base());
  });

  it("包裝後的指令在 bash 下：狀態列輸出不變，且旁路有寫檔", async () => {
    const bash = spawnSync("bash", ["-c", "echo ok"]);
    if (bash.status !== 0) return; // 沒有 bash 的環境略過
    const m = (await import(/* @vite-ignore */ slUrl.href)) as SlMod;
    const sb = await sandboxScript();
    const { prefix, suffix } = m.wrapParts(sb.script.replace(/\\/g, "/"));
    const cmd = `${prefix}cat # 原狀態列：把 stdin 原樣印出${suffix}`;
    const input = JSON.stringify({ session_id: SID, cost: { total_cost_usd: 0.75 } });
    const r = spawnSync("bash", ["-c", cmd], { input, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(input);
    for (let i = 0; i < 50 && !existsSync(sb.out); i++) await new Promise((res) => setTimeout(res, 100));
    expect(JSON.parse(await readFile(sb.out, "utf8")).costUsd).toBe(0.75);
  });

  it("applyToFile：寫入前備份，dry-run 不寫", async () => {
    const m = (await import(/* @vite-ignore */ slUrl.href)) as SlMod;
    dir = await mkdtemp(join(tmpdir(), "aim-sl-"));
    const f = join(dir, "settings.json");
    await writeFile(f, JSON.stringify(base(), null, 2) + "\n");
    const dry = m.applyToFile({ mode: "install", settingsPath: f, dryRun: true, scriptPath: P });
    expect(dry.wrote).toBe(false);
    const r = m.applyToFile({ mode: "install", settingsPath: f, scriptPath: P });
    expect(r.wrote).toBe(true);
    expect(r.backup && existsSync(r.backup)).toBe(true);
    m.applyToFile({ mode: "uninstall", settingsPath: f, scriptPath: P });
    expect(JSON.parse(await readFile(f, "utf8"))).toEqual(base());
  });

  it("applyToFile：hooks 結構跟狀態列無關，格式不對也照樣包裝／還原", async () => {
    const m = (await import(/* @vite-ignore */ slUrl.href)) as SlMod;
    dir = await mkdtemp(join(tmpdir(), "aim-sl-"));
    const f = join(dir, "settings.json");
    const odd = { ...base(), hooks: { Stop: {} } };
    await writeFile(f, JSON.stringify(odd, null, 2) + "\n");
    expect(m.applyToFile({ mode: "install", settingsPath: f, scriptPath: P }).action).toBe("wrap");
    m.applyToFile({ mode: "uninstall", settingsPath: f, scriptPath: P });
    expect(JSON.parse(await readFile(f, "utf8"))).toEqual(odd);
  });

  it("applyToFile：頂層不是物件仍然拒絕", async () => {
    const m = (await import(/* @vite-ignore */ slUrl.href)) as SlMod;
    dir = await mkdtemp(join(tmpdir(), "aim-sl-"));
    const f = join(dir, "settings.json");
    await writeFile(f, "[1,2]\n");
    expect(() => m.applyToFile({ mode: "install", settingsPath: f, scriptPath: P })).toThrow(/頂層/);
  });
});
