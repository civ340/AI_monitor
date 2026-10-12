import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const installUrl = new URL("../hooks/install.mjs", import.meta.url);
const installPath = fileURLToPath(installUrl);

type Change = { event: string; action: string; from?: string; to?: string; count?: number };
type Result = { settings: Record<string, any>; changes: Change[]; changed: boolean };
type FileResult = {
  changed: boolean;
  changes: Change[];
  wrote: boolean;
  backup: string | null;
  created: boolean;
  lookalikes: { event: string; command: string }[];
};
type Mod = {
  mergeHooks: (s: unknown, recordPath: string) => Result;
  removeHooks: (s: unknown, recordPath?: string) => Result;
  isOurCommand: (c: unknown, recordPath?: string) => boolean;
  commandFor: (recordPath: string) => string;
  defaultRecordPath: () => string;
  applyToFile: (o: { mode: "install" | "uninstall"; settingsPath: string; dryRun?: boolean; recordPath?: string; now?: Date }) => FileResult;
};

const REC = "C:/lab/AI_monitor/hooks/record.mjs";
const CMD = `node "${REC}"`;
const EVENTS = ["SubagentStart", "SubagentStop", "PreToolUse", "Notification", "UserPromptSubmit", "Stop", "PostToolUse"];

/** 仿真實全域設定：別人的 hook 掛在跟我們重疊的事件上，外加一堆其他 key */
const foreign = () => ({
  permissions: { allow: ["Bash(ls)"] },
  model: "opus",
  env: { FOO: "bar" },
  hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'python3 "C:/x/block_dangerous.py"' }] }],
    Stop: [
      {
        matcher: "",
        hooks: [
          { type: "command", command: 'python3 "C:/x/save_session.py"' },
          { type: "command", command: 'bash "C:/x/gate.sh"', timeout: 30 },
        ],
      },
    ],
    SubagentStop: [{ matcher: "", hooks: [{ type: "command", command: 'bash "C:/x/sub.sh"', timeout: 30 }] }],
    PostToolUseFailure: [{ matcher: "", hooks: [{ type: "command", command: 'python3 "C:/x/log_errors.py"' }] }],
    Notification: [{ matcher: "", hooks: [{ type: "command", command: 'python3 "C:/x/toast.py"' }] }],
  },
  statusLine: { type: "command", command: "x" },
});

/** 某事件裡所有 command 字串 */
const commands = (s: Record<string, any>, ev: string): string[] =>
  (s.hooks?.[ev] ?? []).flatMap((g: any) => g.hooks.map((h: any) => h.command));

describe("hooks/install.mjs 純函式", () => {
  let m: Mod;
  beforeEach(async () => {
    m = await import(/* @vite-ignore */ installUrl.href);
  });

  it("沒有 hooks key → 建出 7 個事件，PreToolUse 帶 Agent/Task matcher", () => {
    const { settings, changed } = m.mergeHooks({ model: "opus" }, REC);
    expect(changed).toBe(true);
    expect(Object.keys(settings)).toEqual(["model", "hooks"]);
    expect(Object.keys(settings.hooks)).toEqual(EVENTS);
    for (const ev of EVENTS) {
      expect(settings.hooks[ev]).toEqual([
        {
          matcher: ev === "PreToolUse" ? "^(Agent|Task)$" : "",
          hooks: [{ type: "command", command: CMD, async: true, timeout: 5 }],
        },
      ]);
    }
  });

  it("同事件已有別人的 hook → 我們的 group 追加在尾端，別人的 group 與其他 key 完全不變", () => {
    const orig = foreign();
    const { settings } = m.mergeHooks(orig, REC);
    expect(orig).toEqual(foreign()); // 不改動傳入物件
    expect(Object.keys(settings)).toEqual(Object.keys(orig));
    for (const ev of Object.keys(orig.hooks) as (keyof ReturnType<typeof foreign>["hooks"])[]) {
      const before = orig.hooks[ev];
      expect(settings.hooks[ev].slice(0, before.length)).toEqual(before);
    }
    expect(settings.hooks.Stop).toHaveLength(2);
    expect(settings.hooks.Stop[1].hooks[0].command).toBe(CMD);
    expect(settings.hooks.PostToolUseFailure).toEqual(orig.hooks.PostToolUseFailure); // 我們不註冊的事件
    // 既有事件順序保留，新事件接在後面
    expect(Object.keys(settings.hooks).slice(0, 5)).toEqual(Object.keys(orig.hooks));
    expect(settings.permissions).toEqual(orig.permissions);
    expect(settings.env).toEqual(orig.env);
  });

  it("裝兩次 == 裝一次，不會重複", () => {
    const once = m.mergeHooks(foreign(), REC);
    const twice = m.mergeHooks(once.settings, REC);
    expect(twice.changed).toBe(false);
    expect(twice.settings).toEqual(once.settings);
    expect(twice.changes.every((c) => c.action === "present")).toBe(true);
    for (const ev of EVENTS) expect(commands(twice.settings, ev).filter((c) => c === CMD)).toHaveLength(1);
  });

  it("舊路徑（repo 搬家前）的項目原封不動，我們的新項目追加在尾端", () => {
    const OLD = 'node "D:/old/place/hooks/record.mjs"';
    const old = m.mergeHooks(foreign(), "D:/old/place/hooks/record.mjs").settings;
    const snapshot = JSON.parse(JSON.stringify(old));
    const { settings, changes, changed } = m.mergeHooks(old, REC);
    expect(old).toEqual(snapshot);
    expect(changed).toBe(true);
    expect(changes.every((c) => c.action === "add")).toBe(true);
    for (const ev of EVENTS) {
      expect(settings.hooks[ev].slice(0, old.hooks[ev].length)).toEqual(old.hooks[ev]); // 舊的完全不變
      expect(settings.hooks[ev]).toHaveLength(old.hooks[ev].length + 1);
      expect(commands(settings, ev)).toContain(OLD);
      expect(settings.hooks[ev][settings.hooks[ev].length - 1].hooks[0].command).toBe(CMD);
    }
    // uninstall（以新路徑）只拿掉新的，舊路徑那筆仍在
    const removed = m.removeHooks(settings, REC);
    expect(removed.settings).toEqual(old);
  });

  it("別的工具的 hooks/record.mjs 永遠不會被 install 或 uninstall 動到", () => {
    const OTHER = 'node "C:/other-tool/hooks/record.mjs"';
    const orig = {
      hooks: {
        Stop: [
          {
            matcher: "",
            hooks: [
              { type: "command", command: OTHER },
              { type: "command", command: "node C:/other-tool/hooks/record.mjs" },
              { type: "command", command: 'node "C:\\other-tool\\hooks\\record.mjs"' },
            ],
          },
        ],
      },
    };
    const inst = m.mergeHooks(orig, REC);
    expect(inst.settings.hooks.Stop[0]).toEqual(orig.hooks.Stop[0]);
    expect(inst.settings.hooks.Stop).toHaveLength(2);
    expect(inst.settings.hooks.Stop[1].hooks[0].command).toBe(CMD);
    const un = m.removeHooks(inst.settings, REC);
    expect(un.settings).toEqual(orig);
    // 只有別人的 → uninstall 什麼都不做
    const un2 = m.removeHooks(orig, REC);
    expect(un2.changed).toBe(false);
    expect(un2.settings).toEqual(orig);
  });

  it("同一路徑的其他寫法（反斜線、大小寫、node.exe、不加引號）視為已存在，不重複新增也不改寫", () => {
    const variant = process.platform === "win32" ? 'node.exe "c:\\LAB\\ai_monitor\\hooks\\record.mjs"  ' : `node.exe ${REC}`;
    const orig = {
      hooks: {
        Stop: [
          {
            matcher: "",
            hooks: [
              { type: "command", command: 'python3 "C:/x/a.py"' },
              { type: "command", command: variant, async: true, timeout: 5 },
            ],
          },
        ],
      },
    };
    const { settings, changes } = m.mergeHooks(orig, REC);
    expect(changes.find((c) => c.event === "Stop")?.action).toBe("present");
    expect(settings.hooks.Stop).toEqual(orig.hooks.Stop);
    // uninstall 只拿掉我們那一筆，別人的留著
    const un = m.removeHooks(orig, REC);
    expect(un.settings.hooks.Stop).toEqual([{ matcher: "", hooks: [orig.hooks.Stop[0]!.hooks[0]] }]);
  });

  it("裝完再移除 → 跟原本 deep-equal（有別人的 hook / 沒有 hooks key / 空物件）", () => {
    for (const orig of [foreign(), { model: "opus" }, {}]) {
      const installed = m.mergeHooks(orig, REC).settings;
      const removed = m.removeHooks(installed, REC);
      expect(removed.changed).toBe(true);
      expect(removed.settings).toEqual(orig);
      expect(Object.keys(removed.settings)).toEqual(Object.keys(orig));
    }
  });

  it("移除時只拿掉我們的；別人的空 group / 別人的 hook 不碰；沒東西可移除 → 不變", () => {
    const orig = { hooks: { Stop: [{ matcher: "", hooks: [] }], Notification: foreign().hooks.Notification } };
    const r = m.removeHooks(orig, REC);
    expect(r.changed).toBe(false);
    expect(r.settings).toEqual(orig);
  });

  it("只認整條 `node <我們的路徑>`；別的 record.mjs、提到路徑的別人指令或串接指令都不算", () => {
    expect(m.isOurCommand(CMD, REC)).toBe(true);
    expect(m.isOurCommand('node "C:\\lab\\AI_monitor\\hooks\\record.mjs"', REC)).toBe(true);
    expect(m.isOurCommand(`node ${REC}`, REC)).toBe(true);
    expect(m.isOurCommand("node /home/u/AI_monitor/hooks/record.mjs", "/home/u/AI_monitor/hooks/record.mjs")).toBe(true);
    expect(m.isOurCommand('node "C:/other-tool/hooks/record.mjs"', REC)).toBe(false);
    expect(m.isOurCommand("node /home/u/AI_monitor/hooks/record.mjs", REC)).toBe(false);
    expect(m.isOurCommand(`python3 "${REC}"`, REC)).toBe(false);
    expect(m.isOurCommand(`${CMD} && echo hi`, REC)).toBe(false);
    expect(m.isOurCommand(`node x && node ${REC}`, REC)).toBe(false);
    expect(m.isOurCommand(`cat "${REC}"`, REC)).toBe(false);
    expect(m.isOurCommand('node ""', REC)).toBe(false);
    expect(m.isOurCommand(undefined, REC)).toBe(false);
    // 不加引號但含 shell 特殊字元 → shell 會拆開執行，不是我們的
    expect(m.isOurCommand("node C:/R&D/AI_monitor/hooks/record.mjs", "C:/R&D/AI_monitor/hooks/record.mjs")).toBe(false);
  });

  it("commandFor 接受的路徑（空白、& | ; < > ( ) %）一定被辨識為我們的；\" ` $ 換行一律拒絕", () => {
    const paths = [
      "C:/R&D/AI_monitor/hooks/record.mjs",
      "C:/Program Files/My Tools/AI_monitor/hooks/record.mjs",
      "C:/a|b;c<d>e/(x) 100%/hooks/record.mjs",
      "/home/u/it's here/hooks/record.mjs",
    ];
    for (const p of paths) {
      const c = m.commandFor(p);
      expect(m.isOurCommand(c, p)).toBe(true);
      expect(m.isOurCommand(c, REC)).toBe(false);
    }
    for (const bad of ['C:/a"b/hooks/record.mjs', "C:/a`b/hooks/record.mjs", "C:/$HOME/hooks/record.mjs", "C:/a\nb/hooks/record.mjs"]) {
      expect(() => m.commandFor(bad)).toThrow();
      expect(() => m.mergeHooks({}, bad)).toThrow();
      expect(() => m.removeHooks({}, bad)).toThrow();
    }
  });

  it("結構不對 → 丟錯（hooks 不是物件、事件值不是陣列、頂層不是物件）", () => {
    expect(() => m.mergeHooks({ hooks: [] }, REC)).toThrow();
    expect(() => m.mergeHooks({ hooks: "x" }, REC)).toThrow();
    expect(() => m.mergeHooks({ hooks: { Stop: {} } }, REC)).toThrow();
    expect(() => m.mergeHooks([], REC)).toThrow();
    expect(() => m.removeHooks({ hooks: null })).toThrow();
  });

  it("record 路徑由 import.meta.url 推得：正斜線、指向 hooks/record.mjs", () => {
    const p = m.defaultRecordPath();
    expect(p).not.toContain("\\");
    expect(p).toMatch(/\/hooks\/record\.mjs$/);
    expect(existsSync(p)).toBe(true);
  });
});

describe("hooks/install.mjs 檔案層 / CLI", () => {
  let dir: string;
  let file: string;
  let m: Mod;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aimon-inst-"));
    file = join(dir, "settings.json");
    m = await import(/* @vite-ignore */ installUrl.href);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [installPath, ...args, "--settings", file], { encoding: "utf8" });
  const backups = async () => (await readdir(dir)).filter((n) => n.includes(".aim-backup-"));

  it("檔案不存在 → 連目錄一起建立、不做備份", async () => {
    file = join(dir, "nested", ".claude", "settings.json");
    const r = m.applyToFile({ mode: "install", settingsPath: file, recordPath: REC });
    expect(r).toMatchObject({ created: true, wrote: true, backup: null });
    const s = JSON.parse(await readFile(file, "utf8"));
    expect(Object.keys(s.hooks)).toEqual(EVENTS);
  });

  it("空檔 → 當成 {} 處理，並先備份", async () => {
    await writeFile(file, "");
    const r = m.applyToFile({ mode: "install", settingsPath: file, recordPath: REC });
    expect(r.wrote).toBe(true);
    expect(await readFile(r.backup!, "utf8")).toBe("");
    expect(Object.keys(JSON.parse(await readFile(file, "utf8")).hooks)).toEqual(EVENTS);
  });

  it("備份檔名 aim-backup-YYYYMMDD-HHmmss、內容與原檔逐位元相同；同一秒第二份不覆蓋", async () => {
    const original = JSON.stringify(foreign(), null, 2) + "\n";
    await writeFile(file, original);
    const now = new Date(2026, 9, 12, 8, 5, 9);
    const r1 = m.applyToFile({ mode: "install", settingsPath: file, recordPath: REC, now });
    expect(r1.backup).toBe(`${file}.aim-backup-20261012-080509`);
    expect(await readFile(r1.backup!, "utf8")).toBe(original);
    const r2 = m.applyToFile({ mode: "uninstall", settingsPath: file, recordPath: REC, now });
    expect(r2.backup).toBe(`${file}.aim-backup-20261012-080509-1`);
    expect(await readFile(file, "utf8")).toBe(original);
    // 沒有殘留暫存檔
    expect((await readdir(dir)).filter((n) => n.includes("aim-tmp"))).toEqual([]);
  });

  it("保留原檔格式：CRLF、4 格縮排、無結尾換行；install→uninstall 後逐位元相同", async () => {
    const original = JSON.stringify(foreign(), null, 4).replace(/\n/g, "\r\n");
    await writeFile(file, original);
    m.applyToFile({ mode: "install", settingsPath: file, recordPath: REC });
    const mid = await readFile(file, "utf8");
    expect(mid).toContain('\r\n    "hooks": {');
    expect(mid.replace(/\r\n/g, "")).not.toContain("\n");
    expect(mid.endsWith("}")).toBe(true);
    m.applyToFile({ mode: "uninstall", settingsPath: file, recordPath: REC });
    expect(await readFile(file, "utf8")).toBe(original);
  });

  it("CLI：不是合法 JSON → 非 0 結束、檔案逐位元不變、沒有備份", async () => {
    const bad = '{ "model": "opus", // comment\n  "hooks": {} }\n';
    await writeFile(file, bad);
    const r = cli("install");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("不是合法 JSON");
    expect(await readFile(file, "utf8")).toBe(bad);
    expect(await backups()).toEqual([]);
  });

  it("CLI：hooks 不是物件 → 非 0 結束、檔案不變", async () => {
    const bad = JSON.stringify({ hooks: ["x"] }, null, 2) + "\n";
    await writeFile(file, bad);
    const r = cli("install");
    expect(r.status).toBe(1);
    expect(await readFile(file, "utf8")).toBe(bad);
    expect(await backups()).toEqual([]);
  });

  it("CLI：--dry-run 只印摘要、不寫檔不備份；第二次 install 印「沒有需要變更」", async () => {
    const original = JSON.stringify(foreign(), null, 2) + "\n";
    await writeFile(file, original);
    const dry = cli("install", "--dry-run");
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain("[dry-run]");
    expect(dry.stdout).toContain("+ SubagentStart");
    expect(await readFile(file, "utf8")).toBe(original);
    expect(await backups()).toEqual([]);

    expect(cli("install").status).toBe(0);
    const after1 = await readFile(file, "utf8");
    expect(await backups()).toHaveLength(1);
    const again = cli("install");
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("沒有需要變更");
    expect(await readFile(file, "utf8")).toBe(after1);
    expect(await backups()).toHaveLength(1);

    const un = cli("uninstall");
    expect(un.status).toBe(0);
    expect(await readFile(file, "utf8")).toBe(original);
  });

  it("CLI：AIM_SETTINGS_PATH 環境變數可覆寫路徑；參數錯誤 → exit 2", async () => {
    const r = spawnSync(process.execPath, [installPath, "install", "--dry-run"], {
      encoding: "utf8",
      env: { ...process.env, AIM_SETTINGS_PATH: file },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(file);
    expect(existsSync(file)).toBe(false);
    expect(spawnSync(process.execPath, [installPath, "bogus"], { encoding: "utf8" }).status).toBe(2);
    expect(spawnSync(process.execPath, [installPath, "install", "--settings"], { encoding: "utf8" }).status).toBe(2);
  });

  it("CLI：--settings= 空值 → exit 2，不會退回預設路徑", async () => {
    const r = spawnSync(process.execPath, [installPath, "install", "--dry-run", "--settings="], {
      encoding: "utf8",
      env: { ...process.env, AIM_SETTINGS_PATH: file },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(existsSync(file)).toBe(false);
  });

  it("路徑含 & 與空白（C:/R&D/My Tools/…）→ 裝得起來、也乾淨移除", async () => {
    const rec = "C:/R&D/My Tools/AI_monitor/hooks/record.mjs";
    const original = JSON.stringify(foreign(), null, 2) + "\n";
    await writeFile(file, original);
    const r1 = m.applyToFile({ mode: "install", settingsPath: file, recordPath: rec });
    expect(r1.wrote).toBe(true);
    const s = JSON.parse(await readFile(file, "utf8"));
    for (const ev of EVENTS) expect(commands(s, ev)).toContain(`node "${rec}"`);
    const r2 = m.applyToFile({ mode: "install", settingsPath: file, recordPath: rec });
    expect(r2.changed).toBe(false);
    const r3 = m.applyToFile({ mode: "uninstall", settingsPath: file, recordPath: rec });
    expect(r3.wrote).toBe(true);
    expect(await readFile(file, "utf8")).toBe(original);
  });

  it("別的工具 / 舊路徑的 record.mjs：install 與 uninstall 都不動，並回報為 lookalikes", async () => {
    const OTHER = 'node "C:/other-tool/hooks/record.mjs"';
    const OLD = 'node "D:/old/AI_monitor/hooks/record.mjs"';
    const orig = foreign();
    orig.hooks.Stop.push({ matcher: "", hooks: [{ type: "command", command: OTHER }] });
    orig.hooks.Notification.push({ matcher: "", hooks: [{ type: "command", command: OLD }] });
    const original = JSON.stringify(orig, null, 2) + "\n";
    await writeFile(file, original);

    const r1 = m.applyToFile({ mode: "install", settingsPath: file, recordPath: REC });
    expect(r1.lookalikes).toEqual([
      { event: "Stop", command: OTHER },
      { event: "Notification", command: OLD },
    ]);
    const s = JSON.parse(await readFile(file, "utf8"));
    expect(s.hooks.Stop.slice(0, orig.hooks.Stop.length)).toEqual(orig.hooks.Stop);
    expect(s.hooks.Notification.slice(0, orig.hooks.Notification.length)).toEqual(orig.hooks.Notification);

    const r2 = m.applyToFile({ mode: "uninstall", settingsPath: file, recordPath: REC });
    expect(r2.lookalikes).toHaveLength(2);
    expect(await readFile(file, "utf8")).toBe(original);
  });

  it("CLI：install --dry-run 對看起來像 record.mjs 的別人項目印提醒、不修改", async () => {
    const OTHER = 'node "C:/other-tool/hooks/record.mjs"';
    const original = JSON.stringify({ hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: OTHER }] }] } }, null, 2) + "\n";
    await writeFile(file, original);
    const r = cli("install", "--dry-run");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("注意");
    expect(r.stdout).toContain(OTHER);
    expect(await readFile(file, "utf8")).toBe(original);
  });
});
