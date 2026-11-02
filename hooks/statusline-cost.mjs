/**
 * 狀態列旁路：從 Claude Code 餵給狀態列的 stdin JSON 取出 session_id 與 cost.total_cost_usd
 * （Claude Code 自己算的原生成本，claude-hud 顯示的就是這個），寫到 .data/native-cost/<session_id>.json。
 * dashboard 有這個檔就優先用它，沒有才退回 token 估算 —— 跟 claude-hud 的 resolveSessionCost 同一個順序。
 *
 * 只寫「數字與時間」：不存模型名、路徑、對話內容。任何錯誤都安靜結束（exit 0），不能影響狀態列。
 * 由 hooks/statusline.mjs install 掛到 statusLine.command 前面，在背景執行。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("../.data/native-cost/", import.meta.url));
/** 與 server/collectors/claudeTasks.ts 的 SESSION_ID_RE 相同：session_id 會組成檔名，只收 UUID */
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 狀態列 stdin 正常只有幾 KB；超過就不處理 */
const MAX_INPUT_BYTES = 1024 * 1024;

/** 解析 stdin；不合法回 null。Bedrock / Vertex 的原生成本 claude-hud 也不採用，這裡同樣略過 */
export function parseStatusInput(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object") return null;
  const sid = raw.session_id;
  if (typeof sid !== "string" || !SESSION_ID_RE.test(sid)) return null;
  const cost = raw.cost?.total_cost_usd;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return null;
  const modelId = typeof raw.model?.id === "string" ? raw.model.id : "";
  if (modelId.toLowerCase().includes("anthropic.claude-") || modelId.includes("@")) return null;
  return { sessionId: sid.toLowerCase(), costUsd: cost };
}

function main() {
  let text;
  try {
    const buf = readFileSync(0);
    if (buf.length > MAX_INPUT_BYTES) return;
    text = buf.toString("utf8");
  } catch {
    return;
  }
  const parsed = parseStatusInput(text);
  if (!parsed) return;
  try {
    mkdirSync(DIR, { recursive: true });
    const file = `${DIR}${parsed.sessionId}.json`;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ v: 1, costUsd: parsed.costUsd, ts: Date.now() }));
    renameSync(tmp, file);
  } catch {
    // 寫不進去就算了，下次狀態列更新再寫
  }
}

// 只有直接執行時才跑；被測試 import 時不動作（寫法同 install.mjs）
const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  const argv1 = resolve(process.argv[1]);
  return process.platform === "win32" ? self.toLowerCase() === argv1.toLowerCase() : self === argv1;
})();

if (isDirectRun) main();
