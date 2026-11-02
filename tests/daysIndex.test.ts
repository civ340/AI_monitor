import { describe, it, expect, afterEach } from "vitest";
import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaySummary, HistoryEvent } from "@shared/types.js";
import { computeDays, computeDaySummary, dayStartOffset, HistoryDaysIndex, localDateKey, readHistory, serverStartEvent } from "@server/history.js";

const H = 3_600_000;
const D1 = new Date("2026-10-05T00:00:00").getTime();
const D4 = new Date("2026-10-08T00:00:00").getTime();

/** mulberry32：固定種子 */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STATES = ["working", "waiting", "idle", "error"] as const;

function randomEvents(r: () => number): HistoryEvent[] {
  const n = Math.floor(r() * 40);
  const out: HistoryEvent[] = [];
  for (let i = 0; i < n; i++) {
    // 刻意讓 ts 常常重複（整點），並偶爾落在日界上
    const ts = D1 + Math.floor(r() * 4 * 24) * H + (r() < 0.5 ? 0 : Math.floor(r() * 3_600_000));
    if (r() < 0.12) {
      const e = serverStartEvent(ts, r() < 0.6 ? ts - Math.floor(r() * 5 * H) : undefined);
      out.push(e);
      continue;
    }
    const transient = r() < 0.3;
    const id = (transient ? "sub:" : "claude:") + Math.floor(r() * 3);
    const pick = (): HistoryEvent["to"] => (r() < 0.2 ? null : STATES[Math.floor(r() * STATES.length)]!);
    out.push({
      ts,
      id,
      name: transient ? "Explore" : "Claude Code",
      kind: transient ? "transient" : "resident",
      from: r() < 0.25 ? null : pick(),
      to: pick(),
    });
  }
  return out;
}

function reference(events: HistoryEvent[], days: number, now: number): DaySummary[] {
  const out: DaySummary[] = [];
  for (let i = days - 1; i >= 0; i--) {
    out.push(computeDaySummary(events, dayStartOffset(now, -i), dayStartOffset(now, -i + 1), now));
  }
  return out;
}

describe("computeDays 單趟 == 逐日重算", () => {
  it("隨機事件串（固定種子，含未排序、重複 ts、marker）", () => {
    const r = rng(20261012);
    for (let c = 0; c < 400; c++) {
      const events = randomEvents(r);
      const sortedOrNot = r() < 0.5 ? events : [...events].sort((a, b) => a.ts - b.ts);
      const now = D1 + Math.floor(r() * 6 * 24) * H + Math.floor(r() * 3_600_000);
      const days = 1 + Math.floor(r() * 7);
      expect(computeDays(sortedOrNot, days, now)).toEqual(reference(sortedOrNot, days, now));
    }
  });
});

describe("HistoryDaysIndex", () => {
  let dir = "";
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = "";
  });

  const line = (e: HistoryEvent): string => JSON.stringify(e) + "\n";
  const e = (ts: number, from: HistoryEvent["from"], to: HistoryEvent["to"]): HistoryEvent => ({ ts, id: "claude:a", name: "Claude Code", kind: "resident", from, to });
  const NOW = D4 + 5 * H;

  async function fresh(file: string, days: number, now: number): Promise<DaySummary[]> {
    return computeDays(await readHistory(file, dayStartOffset(now, -(days - 1)), Number.POSITIVE_INFINITY), days, now);
  }

  it("結果與直接讀檔計算相同；過去日子被快取，且不重讀也相同", async () => {
    dir = await mkdtemp(join(tmpdir(), "daysidx-"));
    const file = join(dir, "history.jsonl");
    await writeFile(file, [e(D1 + H, null, "working"), e(D1 + 3 * H, "working", "idle"), e(D4 + H, null, "working")].map(line).join(""));
    const idx = new HistoryDaysIndex(file);
    const a = await idx.days(4, NOW);
    expect(a).toEqual(await fresh(file, 4, NOW));
    expect(a[0]!.workingMs).toBe(2 * H);
    expect(idx.cachedDays).toBeGreaterThan(0);
    expect(await idx.days(4, NOW)).toEqual(a);
    // usage 不進快取
    const u = await idx.days(4, NOW, (d) => (d === localDateKey(D1) ? { inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 9 } : undefined));
    expect(u[0]!.usage.costUsd).toBe(9);
    expect((await idx.days(4, NOW))[0]!.usage.costUsd).toBe(0);
  });

  it("append 新事件：增量讀入、今天重算、過去日子快取保留", async () => {
    dir = await mkdtemp(join(tmpdir(), "daysidx-"));
    const file = join(dir, "history.jsonl");
    await writeFile(file, [e(D1 + H, null, "working"), e(D1 + 3 * H, "working", "idle"), e(D4 + H, null, "working")].map(line).join(""));
    const idx = new HistoryDaysIndex(file);
    await idx.days(4, NOW);
    const cached = idx.cachedDays;
    await appendFile(file, line(e(D4 + 2 * H, "working", "idle")));
    const b = await idx.days(4, NOW);
    expect(b).toEqual(await fresh(file, 4, NOW));
    expect(b[3]!.workingMs).toBe(H);
    expect(idx.cachedDays).toBe(cached);
  });

  it("半行不讀，補完後才算", async () => {
    dir = await mkdtemp(join(tmpdir(), "daysidx-"));
    const file = join(dir, "history.jsonl");
    await writeFile(file, line(e(D4 + H, null, "working")));
    const idx = new HistoryDaysIndex(file);
    await idx.days(1, NOW);
    const full = line(e(D4 + 2 * H, "working", "idle"));
    await appendFile(file, full.slice(0, 10));
    expect((await idx.days(1, NOW))[0]!.workingMs).toBe(NOW - (D4 + H));
    await appendFile(file, full.slice(10));
    expect((await idx.days(1, NOW))[0]!.workingMs).toBe(H);
  });

  it("遲到的舊 ts 事件讓受影響的快取失效", async () => {
    dir = await mkdtemp(join(tmpdir(), "daysidx-"));
    const file = join(dir, "history.jsonl");
    await writeFile(file, [e(D1 + H, null, "working"), e(D1 + 3 * H, "working", "idle"), e(D4 + H, null, "working")].map(line).join(""));
    const idx = new HistoryDaysIndex(file);
    const before = await idx.days(4, NOW);
    await appendFile(file, line({ ...e(D1 + 5 * H, null, "working"), id: "claude:b" }) + line({ ...e(D1 + 6 * H, "working", "idle"), id: "claude:b" }));
    const after = await idx.days(4, NOW);
    expect(after).toEqual(await fresh(file, 4, NOW));
    expect(after[0]!.workingMs).toBe(before[0]!.workingMs + H);
  });

  it("窗口後尚無事件的日子不快取；之後出現 server-start 標記會改變結果", async () => {
    dir = await mkdtemp(join(tmpdir(), "daysidx-"));
    const file = join(dir, "history.jsonl");
    const D2 = D1 + 24 * H;
    await writeFile(file, line(e(D1 + H, null, "working")));
    const now = D2 + 10 * H;
    const idx = new HistoryDaysIndex(file);
    const a = await idx.days(2, now);
    expect(idx.cachedDays).toBe(0);
    expect(a[0]!.workingMs).toBe(24 * H - H);
    await appendFile(file, line(serverStartEvent(D2 + 5 * H, D1 + 3 * H)));
    const b = await idx.days(2, now);
    expect(b).toEqual(await fresh(file, 2, now));
    expect(b[0]!.workingMs).toBe(2 * H);
  });

  it("rotate：.1 出現、目前檔換新，全部重讀並清快取", async () => {
    dir = await mkdtemp(join(tmpdir(), "daysidx-"));
    const file = join(dir, "history.jsonl");
    await writeFile(file, [e(D1 + H, null, "working"), e(D1 + 3 * H, "working", "idle"), e(D4 + H, null, "working")].map(line).join(""));
    const idx = new HistoryDaysIndex(file);
    await idx.days(4, NOW);
    await rename(file, file + ".1");
    await writeFile(file, line(e(D4 + 2 * H, "working", "idle")));
    const out = await idx.days(4, NOW);
    expect(out).toEqual(await fresh(file, 4, NOW));
    expect(out[0]!.workingMs).toBe(2 * H);
    // 舊檔被丟掉（只剩新檔）：位移縮小也要重讀
    await rm(file + ".1");
    await writeFile(file, line(e(D4 + 3 * H, null, "working")));
    expect(await idx.days(4, NOW)).toEqual(await fresh(file, 4, NOW));
  });

  it("檔案不存在不崩，全是空日子", async () => {
    dir = await mkdtemp(join(tmpdir(), "daysidx-"));
    const idx = new HistoryDaysIndex(join(dir, "none.jsonl"));
    const out = await idx.days(3, NOW);
    expect(out.map((d) => d.workingMs)).toEqual([0, 0, 0]);
  });
});
