/**
 * 把 hooks/record.mjs 註冊到「全域」Claude Code 設定（預設 ~/.claude/settings.json），
 * 讓每個專案的 session 都會觸發 hook —— waiting 狀態與 subagent 追蹤才不會只限於這個 repo。
 *
 * 用法：
 *   node hooks/install.mjs install   [--dry-run] [--settings <path>]
 *   node hooks/install.mjs uninstall [--dry-run] [--settings <path>]
 *   （也可用環境變數 AIM_SETTINGS_PATH 指定設定檔；--settings 優先）
 *
 * 鐵律：這支腳本動的是使用者的全域設定，裡面還有別人的 hook 與其他設定。
 *   - 只碰「我們的」hook 項目（command 正好是 `node "<這個 repo 的 hooks/record.mjs 絕對路徑>"`），
 *     其他 key / hook / 順序一律原封不動；別的工具的 record.mjs、或 repo 搬家前留下的舊路徑都算「別人的」，不改也不刪
 *   - 檔案存在但不是合法 JSON、或結構不對 → 中止、什麼都不寫
 *   - 寫入前先備份（settings.json.aim-backup-YYYYMMDD-HHmmss），再用暫存檔 + rename 原子替換
 *   - 寫入前再讀一次原檔，若期間被別的程式改過 → 中止，不蓋掉別人的修改
 */
import {
  copyFileSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

/** 跟 .claude/settings.local.json 既有的 7 個註冊一致（順序也一致） */
export const HOOK_EVENTS = [
  { event: "SubagentStart", matcher: "" },
  { event: "SubagentStop", matcher: "" },
  { event: "PreToolUse", matcher: "^(Agent|Task)$" },
  { event: "Notification", matcher: "" },
  { event: "UserPromptSubmit", matcher: "" },
  { event: "Stop", matcher: "" },
  { event: "PostToolUse", matcher: "" },
];

/** 本機 record.mjs 的絕對路徑（正斜線、磁碟代號大寫），跟 settings.local.json 的寫法一致 → Claude Code 會視為同一條 command 去重 */
export function defaultRecordPath() {
  return normalizeRecordPath(fileURLToPath(new URL("./record.mjs", import.meta.url)));
}

export function normalizeRecordPath(p) {
  return p.replace(/\\/g, "/").replace(/^([a-z]):/, (_, d) => d.toUpperCase() + ":");
}

/** 雙引號內的 shell 仍會解讀 " ` $（與換行），這些字元一律拒絕 */
const FORBIDDEN_PATH_CHARS = /["`$\r\n]/;

export function commandFor(recordPath) {
  // command 會交給 shell 執行：路徑一律加雙引號（空白、& | ; < > 在引號內都只是字面字元）；
  // 引號內仍有特殊意義的字元則寧可拒絕，也不要組出會被誤解析的指令
  if (typeof recordPath !== "string" || recordPath === "" || FORBIDDEN_PATH_CHARS.test(recordPath)) {
    throw new Error(`record.mjs 路徑含有不允許的字元（" \` $ 或換行）：${recordPath}`);
  }
  return `node "${recordPath}"`;
}

/**
 * 從 command 取出 `node <路徑>` 的路徑；不是這個形狀就回 null。
 *   - 加引號：`node "<任何不含 " 與換行的字元>"` —— 這正是 commandFor 產生的形狀，所以 commandFor 接受的路徑一定拆得回來
 *   - 不加引號：只接受不含空白與任何 shell 特殊字元的單一 token（`node C:/R&D/...` 這種實際上會被 shell 拆開的不算）
 * 錨定整行：`node x && …`、`node "…" && echo` 之類的串接指令都不符合。
 */
const NODE_CMD_RE = /^\s*node(?:\.exe)?\s+(?:"([^"\r\n]*)"|([^\s"'`$&|;<>()^%!*?[\]{}]+))\s*$/i;

function commandPath(command) {
  if (typeof command !== "string") return null;
  const m = NODE_CMD_RE.exec(command);
  if (!m) return null;
  return m[1] ?? m[2];
}

/** 比對用的正規化：反斜線→正斜線、去掉尾端空白；Windows 檔案系統不分大小寫 → 一律轉小寫 */
function pathKey(p) {
  const s = p.replace(/\\/g, "/").trimEnd();
  return process.platform === "win32" ? s.toLowerCase() : s;
}

/**
 * 辨識「我們的」hook：command 必須正好是 `node`/`node.exe` + 這個 repo 的 record.mjs 路徑
 * （可加雙引號；正反斜線視為相同；Windows 上不分大小寫）。
 * 刻意只認「自己的路徑」而不是「任何 …/hooks/record.mjs」—— 別的工具剛好也叫 hooks/record.mjs 時，
 * 不能被改寫或移除；repo 搬家前留下的舊路徑也同樣當成別人的、原封不動（見 README）。
 */
export function isOurCommand(command, recordPath = defaultRecordPath()) {
  const p = commandPath(command);
  return p !== null && p !== "" && pathKey(p) === pathKey(recordPath);
}

/** 不是我們的、但看起來像某個 hooks/record.mjs 的 command（別的工具或舊路徑）—— 只用來提醒，絕不修改 */
const LOOKALIKE_RE = /[\\/]hooks[\\/]record\.mjs\b/i;

export function findLookalikes(settings, recordPath = defaultRecordPath()) {
  const found = [];
  if (!isPlainObject(settings) || !isPlainObject(settings.hooks)) return found;
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      for (const h of groupHooks(g) ?? []) {
        if (!isPlainObject(h) || typeof h.command !== "string") continue;
        if (LOOKALIKE_RE.test(h.command) && !isOurCommand(h.command, recordPath)) found.push({ event, command: h.command });
      }
    }
  }
  return found;
}

function hookEntry(recordPath) {
  return { type: "command", command: commandFor(recordPath), async: true, timeout: 5 };
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** 單一 matcher-group 的 hooks 陣列（結構不對就當成別人的、不碰） */
const groupHooks = (group) => (isPlainObject(group) && Array.isArray(group.hooks) ? group.hooks : null);

function cloneSettings(settings) {
  // 設定檔本來就是純 JSON，用 JSON 來回最單純（保留 key 順序）
  return JSON.parse(JSON.stringify(settings));
}

/** 結構檢查：頂層必須是物件；hooks 若存在必須是物件；各事件值必須是陣列 */
function assertShape(settings) {
  if (!isPlainObject(settings)) throw new Error("設定檔頂層不是 JSON 物件");
  if (settings.hooks === undefined) return;
  if (!isPlainObject(settings.hooks)) throw new Error("設定檔的 hooks 不是物件");
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) throw new Error(`設定檔的 hooks.${event} 不是陣列`);
  }
}

/**
 * 加入我們的 hook。不改動傳入物件，也從不修改任何既有項目。
 * - 該事件已有我們的項目（同一個 record 路徑）→ 不動
 * - 沒有 → 在該事件陣列尾端追加一個新的 matcher-group；別人的 group（包括舊路徑 / 別的工具的 record.mjs）一律不碰
 * @returns {{ settings: object, changes: Array<{event: string, action: "add"|"present", matcher?: string, to: string}>, changed: boolean }}
 */
export function mergeHooks(settings, recordPath) {
  assertShape(settings);
  const next = cloneSettings(settings);
  const command = commandFor(recordPath);
  if (next.hooks === undefined) next.hooks = {};
  const changes = [];

  for (const { event, matcher } of HOOK_EVENTS) {
    if (next.hooks[event] === undefined) next.hooks[event] = [];
    const groups = next.hooks[event];
    const present = groups.some((group) =>
      (groupHooks(group) ?? []).some((h) => isPlainObject(h) && isOurCommand(h.command, recordPath)),
    );
    if (present) {
      changes.push({ event, action: "present", to: command });
    } else {
      groups.push({ matcher, hooks: [hookEntry(recordPath)] });
      changes.push({ event, action: "add", matcher, to: command });
    }
  }

  return { settings: next, changes, changed: changes.some((c) => c.action !== "present") };
}

/**
 * 移除我們的 hook（所有事件都掃；只認 command 正好指向 recordPath 的項目）。不改動傳入物件。
 * 只有「因為拿掉我們的項目而變空」的 group / 事件才刪；本來就空的別人的結構不碰。
 * hooks 物件整個變空時才刪掉 hooks key。
 * @returns {{ settings: object, changes: Array<{event: string, action: "remove", count: number}>, changed: boolean }}
 */
export function removeHooks(settings, recordPath = defaultRecordPath()) {
  commandFor(recordPath); // 路徑驗證與 install 一致
  assertShape(settings);
  const next = cloneSettings(settings);
  const changes = [];
  if (next.hooks === undefined) return { settings: next, changes, changed: false };

  for (const event of Object.keys(next.hooks)) {
    const groups = next.hooks[event];
    let removed = 0;
    for (let i = groups.length - 1; i >= 0; i--) {
      const hooks = groupHooks(groups[i]);
      if (!hooks) continue;
      const before = hooks.length;
      const kept = hooks.filter((h) => !(isPlainObject(h) && isOurCommand(h.command, recordPath)));
      if (kept.length === before) continue;
      removed += before - kept.length;
      if (kept.length === 0) groups.splice(i, 1);
      else groups[i].hooks = kept;
    }
    if (removed > 0) {
      changes.push({ event, action: "remove", count: removed });
      if (groups.length === 0) delete next.hooks[event];
    }
  }
  if (changes.length > 0 && Object.keys(next.hooks).length === 0) delete next.hooks;

  return { settings: next, changes, changed: changes.length > 0 };
}

/**
 * 只剩「別人的」設定的樣子：拿掉我們的項目與因此變空的 group，再把空的事件陣列 / 空 hooks 收掉。
 * 新舊兩邊都套同一套正規化，用來比對合併前後別人的設定是否完全相同。
 */
function foreignView(settings, recordPath) {
  const s = cloneSettings(settings);
  if (!isPlainObject(s.hooks)) return s;
  for (const event of Object.keys(s.hooks)) {
    const groups = s.hooks[event];
    for (let i = groups.length - 1; i >= 0; i--) {
      const hooks = groupHooks(groups[i]);
      if (!hooks) continue;
      const kept = hooks.filter((h) => !(isPlainObject(h) && isOurCommand(h.command, recordPath)));
      if (kept.length === hooks.length) continue;
      if (kept.length === 0) groups.splice(i, 1);
      else groups[i].hooks = kept;
    }
    if (groups.length === 0) delete s.hooks[event];
  }
  if (Object.keys(s.hooks).length === 0) delete s.hooks;
  return s;
}

// ───────────────────────────── 檔案層 ─────────────────────────────

/** 讀出原檔的格式（縮排、換行、結尾換行、BOM），寫回時照原樣 */
export function detectFormat(text) {
  const bom = text.charCodeAt(0) === 0xfeff;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const m = /\n([ \t]+)\S/.exec(text);
  let indent = 2;
  if (m) indent = m[1].startsWith("\t") ? "\t" : m[1].length;
  const trailingNewline = text.length === 0 ? true : /\n$/.test(text);
  return { bom, eol, indent, trailingNewline };
}

export function serialize(settings, fmt) {
  let out = JSON.stringify(settings, null, fmt.indent);
  if (fmt.eol !== "\n") out = out.replace(/\n/g, fmt.eol);
  if (fmt.trailingNewline) out += fmt.eol;
  return (fmt.bom ? "﻿" : "") + out;
}

/**
 * 讀設定檔：不存在 → null；空檔（只有空白）→ {}；不是合法 JSON → 丟錯
 * checkHooks＝false：只檢查頂層是物件（給不碰 hooks 的呼叫端，例如 statusline 包裝）
 */
export function readSettings(file, { checkHooks = true } = {}) {
  if (!existsSync(file)) return { exists: false, raw: null, settings: {}, fmt: detectFormat("") };
  const raw = readFileSync(file);
  const text = raw.toString("utf8");
  const body = text.replace(/^﻿/, "");
  let settings;
  if (body.trim() === "") settings = {};
  else {
    try {
      settings = JSON.parse(body);
    } catch (e) {
      throw new Error(`設定檔不是合法 JSON：${file}（${e.message}）`);
    }
  }
  if (checkHooks) assertShape(settings);
  else if (!isPlainObject(settings)) throw new Error("設定檔頂層不是 JSON 物件");
  return { exists: true, raw, settings, fmt: detectFormat(text) };
}

const pad = (n) => String(n).padStart(2, "0");
export function backupStamp(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** 同一秒跑兩次也不能蓋掉前一份備份 → 名稱撞到就加流水號；COPYFILE_EXCL 保證不覆寫既有檔 */
export function makeBackup(file, now) {
  const base = `${file}.aim-backup-${backupStamp(now)}`;
  for (let i = 0; i < 100; i++) {
    const target = i === 0 ? base : `${base}-${i}`;
    try {
      copyFileSync(file, target, fsConstants.COPYFILE_EXCL);
      return target;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  throw new Error("找不到可用的備份檔名");
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Windows 上目標檔若正被別的程式開著，rename 可能短暫 EPERM/EBUSY → 稍等重試幾次 */
function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
      sleepSync(50 * (attempt + 1));
    }
  }
}

/** 暫存檔 + rename；rename 前確認原檔沒被別人改過 */
export function atomicWrite(file, content, originalRaw) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(file)}.aim-tmp-${process.pid}-${Date.now()}`);
  let mode;
  try {
    mode = statSync(file).mode & 0o777;
  } catch {
    mode = undefined;
  }
  try {
    writeFileSync(tmp, content, { encoding: "utf8", flag: "wx", ...(mode !== undefined ? { mode } : {}) });
    const current = existsSync(file) ? readFileSync(file) : null;
    const same = current === null ? originalRaw === null : originalRaw !== null && current.equals(originalRaw);
    if (!same) throw new Error(`設定檔在讀取後被其他程式修改過，已中止以免蓋掉別人的變更：${file}`);
    renameWithRetry(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** 設定檔若是 symlink（dotfiles 管理常見），要寫到實際目標，不能把 symlink 換成一般檔 */
export function resolveTarget(file) {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

/**
 * 對設定檔執行 install / uninstall。
 * @param {{ mode: "install"|"uninstall", settingsPath: string, dryRun?: boolean, recordPath?: string, now?: Date }} opts
 * @returns {{ changed: boolean, changes: object[], wrote: boolean, backup: string|null, created: boolean, target: string }}
 */
export function applyToFile({ mode, settingsPath, dryRun = false, recordPath = defaultRecordPath(), now = new Date() }) {
  const target = resolveTarget(resolve(settingsPath));
  const cur = readSettings(target);
  const result = mode === "install" ? mergeHooks(cur.settings, recordPath) : removeHooks(cur.settings, recordPath);

  // 保險：拿掉我們的項目之後，新舊兩份必須完全一樣 —— 確保別人的設定一個字都沒被動到
  if (!isDeepStrictEqual(foreignView(result.settings, recordPath), foreignView(cur.settings, recordPath))) {
    throw new Error("內部檢查失敗：結果會改到非本工具的設定，已中止");
  }

  const out = {
    changed: result.changed,
    changes: result.changes,
    wrote: false,
    backup: null,
    created: !cur.exists,
    target,
    lookalikes: findLookalikes(cur.settings, recordPath),
  };
  if (!result.changed || dryRun) return out;

  const content = serialize(result.settings, cur.fmt);
  JSON.parse(content.replace(/^﻿/, "")); // 寫出去之前再確認一次是合法 JSON
  if (cur.exists) out.backup = makeBackup(target, now);
  atomicWrite(target, content, cur.raw);
  out.wrote = true;
  return out;
}

/** 這個 repo 自己的 .claude/settings.local.json 是否也註冊了 record.mjs（全域裝好後就多餘了） */
export function localSettingsHasOurHooks(
  file = fileURLToPath(new URL("../.claude/settings.local.json", import.meta.url)),
  recordPath = defaultRecordPath(),
) {
  try {
    const s = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
    if (!isPlainObject(s) || !isPlainObject(s.hooks)) return null;
    for (const groups of Object.values(s.hooks)) {
      if (!Array.isArray(groups)) continue;
      for (const g of groups) for (const h of groupHooks(g) ?? []) if (isPlainObject(h) && isOurCommand(h.command, recordPath)) return file;
    }
  } catch {
    // 讀不到或壞掉就當作沒有
  }
  return null;
}

// ───────────────────────────── CLI ─────────────────────────────

const USAGE = `用法：node hooks/install.mjs <install|uninstall> [--dry-run] [--settings <path>]
  預設設定檔：~/.claude/settings.json（可用 --settings 或環境變數 AIM_SETTINGS_PATH 覆寫）`;

export function parseArgs(argv, env = process.env) {
  let mode = null;
  let dryRun = false;
  let settingsPath = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") dryRun = true;
    else if (a === "--settings") {
      settingsPath = argv[++i];
      if (!settingsPath || settingsPath.startsWith("--")) throw new Error("--settings 需要一個路徑");
    } else if (a.startsWith("--settings=")) {
      settingsPath = a.slice("--settings=".length);
      // 空值不能默默退回預設路徑（可能是變數沒展開），否則會改到使用者沒指定的檔案
      if (!settingsPath) throw new Error("--settings= 需要一個路徑");
    } else if ((a === "install" || a === "uninstall") && mode === null) mode = a;
    else throw new Error(`不認得的參數：${a}`);
  }
  if (!mode) throw new Error("請指定 install 或 uninstall");
  settingsPath ||= env.AIM_SETTINGS_PATH || join(homedir(), ".claude", "settings.json");
  return { mode, dryRun, settingsPath };
}

function describe(change) {
  switch (change.action) {
    case "add":
      return `  + ${change.event.padEnd(17)} 新增 matcher-group（matcher ${JSON.stringify(change.matcher)}）→ ${change.to}`;
    case "present":
      return `  = ${change.event.padEnd(17)} 已存在，不變`;
    case "remove":
      return `  - ${change.event.padEnd(17)} 移除 ${change.count} 個 record.mjs hook`;
    default:
      return `  ? ${JSON.stringify(change)}`;
  }
}

export function main(argv = process.argv.slice(2), { log = console.log, error = console.error, env = process.env } = {}) {
  let opts;
  try {
    opts = parseArgs(argv, env);
  } catch (e) {
    error(`${e.message}\n${USAGE}`);
    return 2;
  }
  let res;
  try {
    res = applyToFile(opts);
  } catch (e) {
    error(`錯誤：${e.message}\n沒有寫入任何檔案。`);
    return 1;
  }

  const verb = opts.mode === "install" ? "安裝" : "移除";
  log(`${opts.dryRun ? "[dry-run] " : ""}${verb} AI_monitor hook → ${res.target}${res.created ? "（檔案不存在，將新建）" : ""}`);
  if (opts.mode === "install") log(`record.mjs：${defaultRecordPath()}`);
  for (const c of res.changes) log(describe(c));

  if (!res.changed) {
    log(opts.mode === "install" ? "已是最新狀態，沒有需要變更的地方。" : "設定檔裡沒有 AI_monitor 的 hook，沒有需要變更的地方。");
  } else if (opts.dryRun) {
    log("[dry-run] 沒有寫入任何檔案。");
  } else {
    if (res.backup) log(`已備份原檔 → ${res.backup}`);
    log(`已寫入 ${res.target}`);
  }

  if (res.lookalikes.length > 0) {
    log(
      `注意：以下 ${res.lookalikes.length} 個 hook 看起來也是 hooks/record.mjs，但不是指向這個 repo 的路徑` +
        `（可能是別的工具，或 repo 搬家前留下的舊路徑）。本工具沒有修改它們；若是舊路徑，請自行移除：`,
    );
    for (const l of res.lookalikes) log(`  ! ${l.event.padEnd(17)} ${l.command}`);
  }

  if (opts.mode === "install") {
    const local = localSettingsHasOurHooks();
    if (local && resolve(local) !== resolve(res.target)) {
      log(
        `提醒：${local} 也註冊了 record.mjs。全域 hook 生效後那份就多餘了` +
          `（指令字串相同時 Claude Code 會去重，不會重複觸發），可以自行移除；本工具不會修改它。`,
      );
    }
  }
  return 0;
}

// 只有直接執行時才跑 CLI；被測試 import 時不動作
const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  const argv1 = resolve(process.argv[1]);
  return process.platform === "win32" ? self.toLowerCase() === argv1.toLowerCase() : self === argv1;
})();

if (isDirectRun) process.exitCode = main();
