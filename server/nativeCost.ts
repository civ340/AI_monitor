import { readdirSync, statSync, unlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SESSION_ID_RE } from "./collectors/claudeTasks.js";

/**
 * Claude Code 原生成本（cost.total_cost_usd），由 hooks/statusline-cost.mjs 從狀態列 stdin 旁路寫入。
 * 有就優先用它、沒有才用 pricing.ts 的 token 估算 —— 跟 claude-hud 的 resolveSessionCost 相同順序。
 * 檔案只含 { v, costUsd, ts }。
 */
export const NATIVE_COST_DIR = fileURLToPath(new URL("../.data/native-cost/", import.meta.url));
/** 這麼久沒更新的檔案在啟動時清掉（session 早就結束了） */
export const NATIVE_COST_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
/** 寫到一半殘留的暫存檔，放這麼久就清掉 */
export const NATIVE_TMP_RETENTION_MS = 60 * 60 * 1000;
/**
 * 狀態列每次刷新都會重寫原生成本檔，所以 transcript 比它新超過這麼久＝旁路沒在跑了
 * （uninstall、狀態列換掉…），這時退回 token 估算，不要一直顯示凍結的舊值。
 */
export const NATIVE_STALE_MS = 5 * 60 * 1000;

export type NativeCost = { costUsd: number; ts: number };

/** transcript 最後寫入時間比原生成本新太多 → 原生值已過時 */
export function isNativeStale(n: NativeCost, transcriptMtimeMs: number | undefined): boolean {
  return transcriptMtimeMs !== undefined && transcriptMtimeMs - n.ts > NATIVE_STALE_MS;
}

/** 讀某 session 的原生成本；沒有檔案或內容不合法回 undefined */
export async function readNativeCost(sessionId: string, dir: string = NATIVE_COST_DIR): Promise<NativeCost | undefined> {
  // sessionId 會組成路徑，只收 UUID（理由同 claudeTasks.readTasks）
  if (!SESSION_ID_RE.test(sessionId)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(dir, `${sessionId.toLowerCase()}.json`), "utf8"));
  } catch {
    return undefined;
  }
  const r = raw as { v?: unknown; costUsd?: unknown; ts?: unknown } | null;
  const c = r?.costUsd;
  const ts = r?.ts;
  if (r?.v !== 1 || typeof c !== "number" || !Number.isFinite(c) || c < 0) return undefined;
  if (typeof ts !== "number" || !Number.isFinite(ts)) return undefined;
  return { costUsd: c, ts };
}

/** 清掉太久沒更新的檔案；寫到一半殘留的 .tmp 放一小時就清。失敗只略過 */
export function pruneNativeCost(now: number = Date.now(), dir: string = NATIVE_COST_DIR): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const keep = n.endsWith(".json") ? NATIVE_COST_RETENTION_MS : n.endsWith(".tmp") ? NATIVE_TMP_RETENTION_MS : null;
    if (keep === null) continue;
    const p = join(dir, n);
    try {
      if (now - statSync(p).mtimeMs > keep) unlinkSync(p);
    } catch {
      // 被別人刪掉或鎖住，下次再說
    }
  }
}
