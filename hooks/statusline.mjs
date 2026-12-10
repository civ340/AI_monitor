/**
 * 把 hooks/statusline-cost.mjs 掛到「全域」Claude Code 狀態列（預設 ~/.claude/settings.json 的 statusLine.command），
 * 讓 dashboard 拿得到 Claude Code 原生成本（cost.total_cost_usd，claude-hud 顯示的那個數字）。
 *
 * 用法：
 *   node hooks/statusline.mjs install   [--dry-run] [--settings <path>]
 *   node hooks/statusline.mjs uninstall [--dry-run] [--settings <path>]
 *
 * 做法：原本的 command 原封不動包進 `{ … }`，前面先把 stdin 存起來、在背景餵一份給 statusline-cost.mjs，
 * 再把同一份 stdin 交給原本的 command —— 狀態列輸出完全不變，旁路失敗也不影響狀態列。
 * uninstall 只在 command 正好是「我們的前綴 + 原 command + 我們的後綴」時才拆回原樣；其他一律不碰。
 * 備份、原子寫入、寫入前比對原檔等安全措施沿用 install.mjs。
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWrite, makeBackup, normalizeRecordPath, readSettings, resolveTarget, serialize } from "./install.mjs";

export function defaultCostScriptPath() {
  return normalizeRecordPath(fileURLToPath(new URL("./statusline-cost.mjs", import.meta.url)));
}

/** 雙引號內的 shell 仍會解讀 " ` $（與換行），這些字元一律拒絕（同 install.mjs） */
const FORBIDDEN_PATH_CHARS = /["`$\r\n]/;

/**
 * 包裝用的前後綴。用換行而不是 `;` 分隔：原 command 結尾若有 `#` 註解，`; }` 會被吃掉，換行不會。
 * 背景子 shell `( … &)` 讓旁路不拖慢狀態列；它的輸出全導到 /dev/null，不會混進狀態列。
 */
export function wrapParts(scriptPath = defaultCostScriptPath()) {
  if (typeof scriptPath !== "string" || scriptPath === "" || FORBIDDEN_PATH_CHARS.test(scriptPath)) {
    throw new Error(`statusline-cost.mjs 路徑含有不允許的字元（" \` $ 或換行）：${scriptPath}`);
  }
  return {
    prefix: `input=$(cat)\n(printf '%s' "$input" | node "${scriptPath}" >/dev/null 2>&1 &)\nprintf '%s' "$input" | {\n`,
    suffix: "\n}",
  };
}

/** 任何路徑的包裝前綴；第 1 組是路徑。用來認出大小寫不同的同一路徑，或 repo 搬家前留下的舊包裝 */
const ANY_PREFIX_RE = /^input=\$\(cat\)\n\(printf '%s' "\$input" \| node "([^"\n]*statusline-cost\.mjs)" >\/dev\/null 2>&1 &\)\nprintf '%s' "\$input" \| \{\n/;

/** 比對路徑：反斜線→正斜線；Windows 檔案系統不分大小寫（同 install.mjs 的 pathKey） */
function pathKey(p) {
  const s = p.replace(/\\/g, "/");
  return process.platform === "win32" ? s.toLowerCase() : s;
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * @returns {{ settings: object, action: "wrap"|"present"|"unwrap"|"absent", from?: string, to?: string }}
 * 沒有 statusLine 或不是 command 型 → 丟錯（原生成本只能從狀態列 stdin 拿到）
 */
export function transform(settings, mode, scriptPath = defaultCostScriptPath()) {
  if (!isPlainObject(settings)) throw new Error("設定檔頂層不是 JSON 物件");
  const { prefix, suffix } = wrapParts(scriptPath);
  const sl = settings.statusLine;
  const cmd = isPlainObject(sl) && sl.type === "command" && typeof sl.command === "string" ? sl.command : null;
  // 看起來有包裝（任何路徑）→ 是不是我們的、尾巴有沒有被改過。認得出但不是完整的我們的包裝就拒絕，
  // 不能回「沒有旁路」讓使用者以為已經卸載
  const m = cmd === null ? null : ANY_PREFIX_RE.exec(cmd);
  const samePath = m !== null && pathKey(m[1]) === pathKey(scriptPath);
  const ours = samePath && cmd.endsWith(suffix) && cmd.length > m[0].length + suffix.length;
  if (m !== null && !ours) {
    throw new Error(
      samePath
        ? "statusLine 的原生成本包裝被手動修改過（結尾不是預期的格式），請手動還原 statusLine.command"
        : `statusLine 已被另一個路徑的 statusline-cost.mjs 包裝過（${m[1]}，可能是 repo 搬家前的舊路徑），請先手動還原`,
    );
  }

  if (mode === "install") {
    if (cmd === null || cmd.trim() === "") {
      throw new Error("設定檔沒有 command 型的 statusLine。原生成本只能從狀態列取得，請先設定狀態列（例如 claude-hud）");
    }
    if (ours) return { settings, action: "present" };
    const to = prefix + cmd + suffix;
    return { settings: { ...settings, statusLine: { ...sl, command: to } }, action: "wrap", from: cmd, to };
  }
  if (!ours) return { settings, action: "absent" };
  const to = cmd.slice(m[0].length, cmd.length - suffix.length);
  return { settings: { ...settings, statusLine: { ...sl, command: to } }, action: "unwrap", from: cmd, to };
}

export function applyToFile({ mode, settingsPath, dryRun = false, scriptPath = defaultCostScriptPath(), now = new Date() }) {
  const target = resolveTarget(resolve(settingsPath));
  // statusline 只動 statusLine：hooks 長什麼樣跟這裡無關，不因它的結構拒絕
  const cur = readSettings(target, { checkHooks: false });
  const res = transform(cur.settings, mode, scriptPath);
  const changed = res.action === "wrap" || res.action === "unwrap";
  const out = { ...res, changed, wrote: false, backup: null, target };
  if (!changed || dryRun) return out;
  const content = serialize(res.settings, cur.fmt);
  JSON.parse(content.replace(/^﻿/, ""));
  if (cur.exists) out.backup = makeBackup(target, now);
  atomicWrite(target, content, cur.raw);
  out.wrote = true;
  return out;
}

const USAGE = `用法：node hooks/statusline.mjs <install|uninstall> [--dry-run] [--settings <path>]
  預設設定檔：~/.claude/settings.json（可用 --settings 或環境變數 AIM_SETTINGS_PATH 覆寫）`;

function parseArgs(argv, env) {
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
      // 跟 hooks/install.mjs 一樣接受 --settings=<path>
      settingsPath = a.slice("--settings=".length);
      if (!settingsPath) throw new Error("--settings= 需要一個路徑");
    } else if ((a === "install" || a === "uninstall") && mode === null) mode = a;
    else throw new Error(`不認得的參數：${a}`);
  }
  if (!mode) throw new Error("請指定 install 或 uninstall");
  settingsPath ||= env.AIM_SETTINGS_PATH || join(homedir(), ".claude", "settings.json");
  return { mode, dryRun, settingsPath };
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
  const tag = opts.dryRun ? "[dry-run] " : "";
  if (res.action === "present") log(`${tag}狀態列已包含原生成本旁路，不用變更。→ ${res.target}`);
  else if (res.action === "absent") log(`${tag}狀態列沒有原生成本旁路，不用變更。→ ${res.target}`);
  else {
    log(`${tag}${res.action === "wrap" ? "包裝" : "還原"} statusLine.command → ${res.target}`);
    log(`  原本：${JSON.stringify(res.from)}`);
    log(`  之後：${JSON.stringify(res.to)}`);
    if (opts.dryRun) log("[dry-run] 沒有寫入任何檔案。");
    else {
      if (res.backup) log(`已備份原檔 → ${res.backup}`);
      log(`已寫入 ${res.target}`);
    }
  }
  return 0;
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  const argv1 = resolve(process.argv[1]);
  return process.platform === "win32" ? self.toLowerCase() === argv1.toLowerCase() : self === argv1;
})();

if (isDirectRun) process.exitCode = main();
