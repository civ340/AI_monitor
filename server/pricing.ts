/**
 * 模型價格表 —— 估算用，核對日 2026-11-02（官方價格表 cached 2026-10-06），可自行調整。
 * 單位：每百萬 token 美元。實際帳單以官方為準；這裡只是讓儀表板有個數量級的概念。
 *
 * - 沒列 cacheRead 的用 input × 0.1
 * - cache write：5 分鐘 TTL＝input × 1.25、1 小時 TTL＝input × 2。
 *   Claude Code 的快取寫入是 1 小時 TTL，transcript 的 usage.cache_creation 有分開記；沒分的一律當 5 分鐘
 * - longAbove：一則訊息的 prompt（input + cacheRead + cacheWrite）超過這個 token 數時改用 long* 價格
 */
export type ModelPrice = {
  /** 模型名前綴（比對時取最長的符合者，所以 claude-opus-5-5 會贏過 claude-opus-5） */
  prefix: string;
  input: number;
  output: number;
  cacheRead?: number;
  contextLimit: number;
  /** 長 prompt 加價門檻（token）與加價後的 input／output 單價 */
  longAbove?: number;
  longInput?: number;
  longOutput?: number;
};

/** 估算口徑版本。估算方式改了（例如開始算 subagent、1 小時快取）就加一，用量帳本看到版本變了只換基準、不算增量 */
export const ESTIMATE_BASIS = 2;

const MILLION_CONTEXT = 1_000_000;

export const PRICES: ModelPrice[] = [
  { prefix: "claude-fable-5-1", input: 10, output: 50, cacheRead: 0.25, contextLimit: MILLION_CONTEXT },
  { prefix: "claude-fable-5", input: 10, output: 50, cacheRead: 1.0, contextLimit: MILLION_CONTEXT },
  { prefix: "claude-opus-5-5", input: 4, output: 20, cacheRead: 0.2, contextLimit: MILLION_CONTEXT },
  { prefix: "claude-opus-5", input: 5, output: 25, contextLimit: MILLION_CONTEXT },
  { prefix: "claude-opus-4-8", input: 5, output: 25, contextLimit: MILLION_CONTEXT },
  { prefix: "claude-opus-4-7", input: 5, output: 25, contextLimit: MILLION_CONTEXT },
  { prefix: "claude-opus-4-6", input: 5, output: 25, contextLimit: MILLION_CONTEXT },
  { prefix: "claude-sonnet-5-5", input: 2, output: 10, cacheRead: 0.2, contextLimit: MILLION_CONTEXT },
  { prefix: "claude-sonnet-5", input: 2, output: 10, cacheRead: 0.2, contextLimit: MILLION_CONTEXT },
  { prefix: "claude-sonnet-4-6", input: 3, output: 15, contextLimit: MILLION_CONTEXT },
  { prefix: "claude-haiku-5-5", input: 0.1, output: 0.5, contextLimit: MILLION_CONTEXT, longAbove: 100_000, longInput: 0.5, longOutput: 2.5 },
  { prefix: "claude-haiku-4-5", input: 1, output: 5, contextLimit: 200_000 },
];

/** 前綴比對：transcript 的 model 可能帶日期後綴或 `[1m]` 之類；比不到回 undefined */
export function findPrice(model: string | undefined): ModelPrice | undefined {
  if (!model) return undefined;
  const m = model.toLowerCase();
  let best: ModelPrice | undefined;
  for (const p of PRICES) {
    if (m.startsWith(p.prefix) && (!best || p.prefix.length > best.prefix.length)) best = p;
  }
  return best;
}

export type TokenCounts = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** cacheCreationTokens 裡屬於 1 小時 TTL 的部分（按 input × 2 計）；沒給＝全部當 5 分鐘 */
  cacheWrite1hTokens?: number;
};

/** 估算一則訊息的美元成本；模型不在價格表內回 undefined（不猜） */
export function estimateCostUsd(model: string | undefined, t: TokenCounts): number | undefined {
  const p = findPrice(model);
  if (!p) return undefined;
  const prompt = t.inputTokens + t.cacheReadTokens + t.cacheCreationTokens;
  const long = p.longAbove !== undefined && prompt > p.longAbove;
  const input = long ? (p.longInput ?? p.input) : p.input;
  const output = long ? (p.longOutput ?? p.output) : p.output;
  const cacheRead = p.cacheRead ?? input * 0.1;
  const w1h = Math.min(t.cacheWrite1hTokens ?? 0, t.cacheCreationTokens);
  const w5m = t.cacheCreationTokens - w1h;
  return (
    (t.inputTokens * input + t.outputTokens * output + t.cacheReadTokens * cacheRead + w5m * input * 1.25 + w1h * input * 2) /
    1_000_000
  );
}

export function contextLimitFor(model: string | undefined): number | undefined {
  return findPrice(model)?.contextLimit;
}
