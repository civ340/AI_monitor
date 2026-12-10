import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentUsage } from "@shared/types.js";
import { contextLimitFor, ESTIMATE_BASIS, estimateCostUsd } from "../pricing.js";
import { SESSION_ID_RE } from "./claudeTasks.js";
import { createReadState, readRange, splitCompleteLines, type ReadState } from "./incrementalRead.js";

export const PROJECTS_ROOT = join(homedir(), ".claude", "projects");

/** model 名是白名單內的短字串，超長一律當異常截斷 */
const MAX_MODEL_CHARS = 64;
/** 超過這個長度的單行直接跳過，不拿去 JSON.parse（含大量工具輸出的行可能很長） */
const MAX_LINE_CHARS = 4 * 1024 * 1024;

/** 一則 assistant 訊息的用量（只有數字與模型名） */
export type MessageUsage = {
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** cacheCreationTokens 裡 1 小時 TTL 的部分（usage.cache_creation.ephemeral_1h_input_tokens） */
  cacheWrite1hTokens: number;
  /** 子 agent（isSidechain）的訊息不代表主 session 的 context 大小 */
  sidechain: boolean;
};

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/**
 * 解析 transcript 的一行。只認 type === "assistant"，且只取 message.id / model / usage 的數字欄位 ——
 * message.content（對話全文）在這裡根本不會被讀出來，更不會離開這個函式。
 */
export function parseAssistantUsage(line: string): { id: string; usage: MessageUsage } | null {
  // 快速排除：非 assistant 行（user/attachment 等佔大宗）連 parse 都不用
  if (line.length > MAX_LINE_CHARS || !line.includes('"assistant"')) return null;
  let raw: { type?: unknown; isSidechain?: unknown; message?: unknown };
  try {
    raw = JSON.parse(line) as typeof raw;
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || raw.type !== "assistant") return null;
  const msg = raw.message as { id?: unknown; model?: unknown; usage?: unknown } | null;
  if (!msg || typeof msg !== "object") return null;
  const u = msg.usage as Record<string, unknown> | null;
  if (!u || typeof u !== "object") return null;
  if (typeof msg.id !== "string" || msg.id === "") return null;
  const cc = u.cache_creation as Record<string, unknown> | null | undefined;
  const cacheCreation = num(u.cache_creation_input_tokens);
  // Claude Code 對失敗／合成訊息會寫 <synthetic> 且 usage 全 0
  const model = typeof msg.model === "string" && msg.model !== "<synthetic>" ? msg.model.slice(0, MAX_MODEL_CHARS) : undefined;
  return {
    id: msg.id.slice(0, 200),
    usage: {
      model,
      inputTokens: num(u.input_tokens),
      outputTokens: num(u.output_tokens),
      cacheReadTokens: num(u.cache_read_input_tokens),
      cacheCreationTokens: cacheCreation,
      cacheWrite1hTokens: Math.min(cacheCreation, num(cc && typeof cc === "object" ? cc.ephemeral_1h_input_tokens : undefined)),
      sidechain: raw.isSidechain === true,
    },
  };
}

export type UsageTracker = {
  /** message.id → 該則最新的用量；同一則訊息串流分段會出現多行，後到的覆蓋前面（不累加） */
  byId: Map<string, MessageUsage>;
  /** 檔案順序中最後一則非 sidechain assistant 訊息 */
  last?: MessageUsage;
};

export function createUsageTracker(): UsageTracker {
  return { byId: new Map() };
}

/** sidechain＝true：這行來自 subagent 的 transcript，不論行內有沒有 isSidechain，都不代表主 session 的 context */
export function applyUsageLine(t: UsageTracker, line: string, sidechain = false): void {
  const parsed = parseAssistantUsage(line);
  if (!parsed) return;
  if (sidechain) parsed.usage.sidechain = true;
  t.byId.set(parsed.id, parsed.usage);
  if (!parsed.usage.sidechain) t.last = parsed.usage;
}

/** 沒看過任何 assistant 訊息時回 undefined —— 不填 usage，不要塞 0 */
export function summarizeUsage(t: UsageTracker): AgentUsage | undefined {
  if (t.byId.size === 0) return undefined;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheCreation = 0;
  let cost = 0;
  let priced = false;
  for (const m of t.byId.values()) {
    input += m.inputTokens;
    output += m.outputTokens;
    cacheRead += m.cacheReadTokens;
    cacheCreation += m.cacheCreationTokens;
    const c = estimateCostUsd(m.model, m);
    if (c !== undefined) {
      cost += c;
      priced = true;
    }
  }
  const usage: AgentUsage = {
    model: t.last?.model,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheCreationTokens: cacheCreation,
    basis: ESTIMATE_BASIS,
  };
  if (t.last) {
    usage.contextTokens = t.last.inputTokens + t.last.cacheReadTokens + t.last.cacheCreationTokens;
    usage.contextLimit = contextLimitFor(t.last.model);
  }
  if (priced) usage.costUsd = cost;
  return usage;
}

/** Claude Code 把 cwd 編成目錄名的規則：所有非英數字元換成 "-"（C:\lab\AI_monitor → C--lab-AI-monitor） */
export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

/** subagent transcript 檔名（agent-<id>.jsonl 之類）；不收路徑字元 */
const SUBAGENT_FILE_RE = /^[A-Za-z0-9._-]{1,200}\.jsonl$/;
/** subagent 檔這麼久沒長大就算「安靜」：之後最多每 SUB_RECHECK_MS 才 stat 一次（長 session 可能有上百個做完的 subagent） */
export const SUB_QUIET_MS = 5 * 60_000;
export const SUB_RECHECK_MS = 5 * 60_000;

/**
 * 增量讀取位置，加上已讀內容的指紋：開頭 SIG_BYTES 與 offset 前 SIG_BYTES。
 * 只往後追加的檔案，已讀過的 bytes 不會變；指紋對不上就是整份被換掉（不論新檔大小）。
 */
type UsageReadState = ReadState & { head: Buffer; tail: Buffer; mtimeMs: number };
const SIG_BYTES = 256;

function createUsageReadState(): UsageReadState {
  return { ...createReadState(), head: Buffer.alloc(0), tail: Buffer.alloc(0), mtimeMs: Number.NaN };
}

function clearReadState(rs: UsageReadState): void {
  rs.offset = 0;
  rs.carry = Buffer.alloc(0);
  rs.head = Buffer.alloc(0);
  rs.tail = Buffer.alloc(0);
  rs.mtimeMs = Number.NaN;
}

/** 一段已讀內容：結束位置 end，以及 end 之前那幾個 bytes */
type SigWindow = { end: number; bytes: Buffer };

/** 檔案目前的開頭與每個 window，是否都跟讀的時候一樣 */
async function windowsMatch(path: string, head: Buffer, windows: SigWindow[]): Promise<boolean> {
  const handle = await open(path, "r");
  try {
    const checks: SigWindow[] = [{ end: head.length, bytes: head }, ...windows];
    for (const w of checks) {
      if (w.bytes.length === 0) continue;
      const buf = Buffer.alloc(w.bytes.length);
      const r = await handle.read(buf, 0, buf.length, w.end - buf.length);
      if (r.bytesRead !== buf.length || !buf.equals(w.bytes)) return false;
    }
    return true;
  } finally {
    await handle.close();
  }
}

/** 檔案目前的開頭與 offset 前那段，是否跟讀的時候一樣 */
async function sigMatches(path: string, rs: UsageReadState): Promise<boolean> {
  if (rs.offset === 0) return true;
  return windowsMatch(path, rs.head, [{ end: rs.offset, bytes: rs.tail }]);
}

type SubState = {
  rs: UsageReadState;
  /** 最後看到的 mtime（算活動時間用） */
  mtimeMs: number;
  /** 最後一次讀到新內容的時間 */
  grewAt: number;
  /** 最後一次 stat 的時間 */
  checkedAt: number;
};

/** 一次讀進記憶體並 parse 的上限；每段之間讓出 event loop，讀數十 MB 的 transcript 不會卡住 HTTP／SSE */
export const READ_CHUNK_BYTES = 2 * 1024 * 1024;

const yieldToEventLoop = (): Promise<void> => new Promise((r) => setImmediate(r));

/**
 * 分段讀出 append-only 檔案上次之後新增的完整行，逐段交給 onLines，段與段之間讓出 event loop。
 * transcript 不會 rotate；檔案變小、或已讀部分的指紋對不上（換成一樣大或更大的另一份），
 * 都視為被取代，從頭重讀。重頭讀之前先呼叫 onReset 讓呼叫端清掉累計狀態。
 * 讀完再核對一次：讀之前的位置、每一段讀完的位置，各自前面那段 bytes 都要跟檔案現在一樣。
 * 讀的途中被換掉時（即使新檔開頭相同），至少有一處對不上；這時讀到的內容新舊混雜，
 * 同樣呼叫 onReset 並把位置歸零，由呼叫端決定要不要再讀一輪。
 */
async function readChunked(
  path: string,
  rs: UsageReadState,
  onLines: (lines: string[]) => void,
  onReset: () => void,
): Promise<{ mtimeMs: number } | undefined> {
  let size: number;
  let mtimeMs: number;
  try {
    const st = await stat(path);
    size = st.size;
    mtimeMs = st.mtimeMs;
  } catch {
    return undefined;
  }
  // 大小與 mtime 都跟上次讀完時一樣：沒有新內容，也不必開檔核對（掃描每幾秒一次，安靜的檔不該每次都開）
  if (size === rs.offset && mtimeMs === rs.mtimeMs) return { mtimeMs };
  if (size < rs.offset || !(await sigMatches(path, rs))) {
    clearReadState(rs);
    onReset();
  }
  const start = rs.offset;
  const windows: SigWindow[] = start > 0 ? [{ end: start, bytes: rs.tail }] : [];
  while (rs.offset < size) {
    const end = Math.min(size, rs.offset + READ_CHUNK_BYTES);
    const buf = await readRange(path, rs.offset, end);
    if (rs.head.length < SIG_BYTES && rs.offset === rs.head.length) {
      rs.head = Buffer.concat([rs.head, buf.subarray(0, SIG_BYTES - rs.head.length)]);
    }
    const joined = Buffer.concat([rs.tail, buf]);
    rs.tail = Buffer.from(joined.subarray(Math.max(0, joined.length - SIG_BYTES)));
    rs.offset = end;
    windows.push({ end, bytes: rs.tail });
    const { lines, carry } = splitCompleteLines(rs.carry, buf);
    rs.carry = carry;
    onLines(lines);
    if (rs.offset < size) await yieldToEventLoop();
  }
  if (rs.offset !== start && !(await windowsMatch(path, rs.head, windows))) {
    clearReadState(rs);
    onReset();
    return { mtimeMs };
  }
  rs.mtimeMs = mtimeMs;
  return { mtimeMs };
}

export type UsageReaderOptions = {
  /**
   * true＝首次讀取在背景完成：read() 立刻回傳（不含 usage），該 session 的 transcript 逐 session 依序讀完後呼叫 onPrimed。
   * 預設 false（read() 等讀完才回，測試用）。
   */
  background?: boolean;
  /** 背景首次讀取完成（usage 已可用）時呼叫，通常用來觸發一次重新掃描 */
  onPrimed?: () => void;
  /** 時鐘（重建退避用），測試注入 */
  now?: () => number;
};

type Entry = {
  path?: string;
  /** <session>/subagents/*.jsonl 各自的讀取位置（subagent 的用量也算進這個 session） */
  subs: Map<string, SubState>;
  /** 背景模式：首次讀取已完成，usage 可對外 */
  primed: boolean;
  priming: boolean;
  rs: UsageReadState;
  tracker: UsageTracker;
  /** 串行化：scan 可能重疊，兩個讀取同時推進同一個 offset 會互相踩到 */
  chain: Promise<unknown>;
  mtimeMs?: number;
  /** 主 transcript 與 subagent transcript 裡最新的 mtime */
  activityMs?: number;
  /** 上次完整讀完一輪的用量：讀到一半放棄或出錯時回傳它，絕不回傳讀一半的總量 */
  lastGood?: AgentUsage;
  /** 放棄或出錯後已清空、正在從頭重建：完整讀完一輪之前，tracker 都只有一部分 */
  rebuilding?: boolean;
  /** 連續放棄重建的次數，以及退避到期時間：期間內直接回傳 lastGood，不再整份重讀 */
  rebuildFails?: number;
  retryAt?: number;
};

/**
 * mtimeMs＝主 transcript 的 mtime（判斷原生成本是否過期用）；
 * activityMs＝連 subagent 一起算的最後活動時間（subagent 在跑時主 transcript 可能很久不動，不能當成卡住）
 */
export type TranscriptUsage = { usage?: AgentUsage; mtimeMs?: number; activityMs?: number };

/**
 * 每個 session 一份增量讀取狀態；用完（session 離場）要呼叫 forget 釋放。
 * root 可注入，方便測試。
 */
/** 讀取途中又有檔案被取代時，最多重讀幾輪（每輪都從頭讀全部檔案） */
const MAX_RESET_PASSES = 4;
/** 放棄重建後的退避：第 n 次連續放棄等 REBUILD_BACKOFF_MS × 2^(n-1)，最多 REBUILD_BACKOFF_MAX_MS */
export const REBUILD_BACKOFF_MS = 5_000;
export const REBUILD_BACKOFF_MAX_MS = 5 * 60_000;

export function createTranscriptUsageReader(root: string = PROJECTS_ROOT, opts: UsageReaderOptions = {}) {
  const entries = new Map<string, Entry>();
  const now = opts.now ?? Date.now;
  /** 背景首次讀取一次只跑一個 session，避免同時 parse 多個大檔 */
  let primeChain: Promise<unknown> = Promise.resolve();

  const locate = async (sessionId: string, cwd: string | undefined): Promise<string | undefined> => {
    const file = `${sessionId}.jsonl`;
    const candidates: string[] = [];
    if (cwd) candidates.push(join(root, encodeProjectDir(cwd), file));
    for (const c of candidates) {
      try {
        await stat(c);
        return c;
      } catch {
        // 編碼規則對不上時走下面的掃描
      }
    }
    try {
      for (const d of await readdir(root)) {
        const p = join(root, d, file);
        try {
          await stat(p);
          return p;
        } catch {
          // 不在這個專案目錄
        }
      }
    } catch {
      // 沒有 projects 目錄
    }
    return undefined;
  };

  return {
    async read(sessionId: string, cwd: string | undefined): Promise<TranscriptUsage> {
      // sessionId 會被組成路徑，先確認只是 UUID（理由同 claudeTasks.readTasks）
      if (!SESSION_ID_RE.test(sessionId)) return {};
      let e = entries.get(sessionId);
      if (!e) {
        e = { rs: createUsageReadState(), subs: new Map(), tracker: createUsageTracker(), chain: Promise.resolve(), primed: !opts.background, priming: false };
        entries.set(sessionId, e);
      }
      const entry = e;
      const run = async (): Promise<TranscriptUsage> => {
        // 這次讀取是否清空過 tracker：清空後若沒讀完一整輪，tracker 只有一部分
        let dirty = entry.rebuilding === true;
        // 放棄重建後的退避期內：不再整份重讀（檔案一直被改寫時，每次掃描都重讀數十 MB 太貴）
        if (entry.rebuilding && entry.retryAt !== undefined && now() < entry.retryAt) {
          return { usage: entry.lastGood, mtimeMs: entry.mtimeMs, activityMs: entry.activityMs };
        }
        const giveUp = (): TranscriptUsage => {
          entry.rebuilding = true;
          entry.rebuildFails = (entry.rebuildFails ?? 0) + 1;
          entry.retryAt = now() + Math.min(REBUILD_BACKOFF_MAX_MS, REBUILD_BACKOFF_MS * 2 ** (entry.rebuildFails - 1));
          return { usage: entry.lastGood, mtimeMs: entry.mtimeMs, activityMs: entry.activityMs };
        };
        try {
          if (!entry.path) entry.path = await locate(sessionId, cwd);
          if (!entry.path) return {};
          const path = entry.path;
          const onLines = (lines: string[]): void => {
            for (const l of lines) applyUsageLine(entry.tracker, l);
          };
          const onSubLines = (lines: string[]): void => {
            for (const l of lines) applyUsageLine(entry.tracker, l, true);
          };
          // 任何一個檔被取代（變小）就全部重讀：tracker 是共用的，沒辦法只扣掉那個檔的訊息
          let reset = false;
          const resetAll = (): void => {
            reset = true;
            dirty = true;
            entry.tracker = createUsageTracker();
            clearReadState(entry.rs);
            entry.subs.clear();
          };
          for (let pass = 0; pass < MAX_RESET_PASSES; pass++) {
            reset = false;
            await readChunked(path, entry.rs, onLines, resetAll);
            // subagent 的 transcript：Claude Code 寫在 <session>/subagents/ 底下，原生成本也包含它們
            const subDir = join(dirname(path), sessionId, "subagents");
            let names: string[] = [];
            try {
              names = (await readdir(subDir)).filter((n) => SUBAGENT_FILE_RE.test(n));
            } catch {
              // 沒有 subagent
            }
            const nowMs = Date.now();
            for (const n of names) {
              let sub = entry.subs.get(n);
              if (!sub) entry.subs.set(n, (sub = { rs: createUsageReadState(), mtimeMs: 0, grewAt: nowMs, checkedAt: Number.NEGATIVE_INFINITY }));
              // 做完的 subagent 不必每次掃描都 stat；偶爾看一下（萬一又被接著寫）
              if (nowMs - sub.grewAt >= SUB_QUIET_MS && nowMs - sub.checkedAt < SUB_RECHECK_MS) continue;
              const before = sub.rs.offset;
              const st = await readChunked(join(subDir, n), sub.rs, onSubLines, resetAll);
              if (reset) break;
              sub.checkedAt = nowMs;
              if (st) sub.mtimeMs = st.mtimeMs;
              if (sub.rs.offset !== before) sub.grewAt = nowMs;
            }
            if (!reset) break;
          }
          if (reset) {
            // 檔案還在被改寫：清乾淨等下次從頭讀，這次回傳上次完整的結果
            resetAll();
            return giveUp();
          }
          entry.mtimeMs = (await stat(path)).mtimeMs;
          let act = entry.mtimeMs;
          for (const sub of entry.subs.values()) if (sub.mtimeMs > act) act = sub.mtimeMs;
          entry.activityMs = act;
        } catch (err) {
          console.error("[claude-usage] 讀取 transcript 失敗:", err);
          if (dirty) {
            // 清空後沒讀完：tracker 只有一部分。整個清掉等下次從頭讀，這次回傳上次完整的結果
            entry.tracker = createUsageTracker();
            clearReadState(entry.rs);
            entry.subs.clear();
            return giveUp();
          }
        }
        const usage = summarizeUsage(entry.tracker);
        entry.lastGood = usage;
        entry.rebuilding = false;
        entry.rebuildFails = 0;
        entry.retryAt = undefined;
        return { usage, mtimeMs: entry.mtimeMs, activityMs: entry.activityMs };
      };
      if (!entry.primed) {
        // 背景首次讀取：先回不含 usage 的結果（只帶 mtime），讀完再通知呼叫端重新掃描
        if (!entry.priming) {
          entry.priming = true;
          const prime = (): Promise<void> =>
            run().then(
              () => {
                entry.primed = true;
                if (entries.get(sessionId) === entry) opts.onPrimed?.();
              },
              () => {},
            );
          primeChain = primeChain.then(prime, prime);
        }
        try {
          if (!entry.path) entry.path = await locate(sessionId, cwd);
          if (entry.path) entry.mtimeMs = (await stat(entry.path)).mtimeMs;
        } catch {
          // 拿不到 mtime 就算了
        }
        return { mtimeMs: entry.mtimeMs };
      }
      const next = entry.chain.then(run, run) as Promise<TranscriptUsage>;
      entry.chain = next.catch(() => {});
      return next;
    },

    /** 釋放指定 session 的增量讀取狀態（只在確定 pid 死亡或 session 檔消失時呼叫） */
    release(sessionIds: Iterable<string>): void {
      for (const id of sessionIds) entries.delete(id);
    },

    /** 只保留還在場的 session，其餘釋放 */
    retainOnly(sessionIds: ReadonlySet<string>): void {
      for (const id of entries.keys()) if (!sessionIds.has(id)) entries.delete(id);
    },
  };
}
