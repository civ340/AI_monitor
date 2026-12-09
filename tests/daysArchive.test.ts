import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HistoryEvent } from "@shared/types.js";
import { ARCHIVE_GRACE_MS, ARCHIVE_RETENTION_DAYS, dayStartOffset, HistoryDaysIndex, localDateKey, MAX_SUMMARY_DAYS, readDaysArchive } from "@server/history.js";

const H = 3_600_000;
const D1 = new Date("2026-10-05T00:00:00").getTime();
const D2 = new Date("2026-10-06T00:00:00").getTime();
const D3 = new Date("2026-10-07T00:00:00").getTime();
const D4 = new Date("2026-10-08T00:00:00").getTime();
const NOW = D4 + 5 * H;

const line = (e: HistoryEvent): string => JSON.stringify(e) + "\n";
const ev = (ts: number, from: HistoryEvent["from"], to: HistoryEvent["to"]): HistoryEvent => ({ ts, id: "claude:a", name: "Claude Code", kind: "resident", from, to });

describe("過去日子的封存（history 輪替後不失憶）", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("歷史完整時封存；之後歷史被輪替掉（換新 process 也一樣），過去的日子仍用封存值", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-arch-"));
    const file = join(dir, "history.jsonl");
    const arch = join(dir, "days-archive.json");
    await writeFile(file, [ev(D1 - H, null, "idle"), ev(D1 + H, "idle", "working"), ev(D1 + 3 * H, "working", "idle"), ev(D3 + H, "idle", "working"), ev(D3 + 2 * H, "working", "idle")].map(line).join(""));
    const before = await new HistoryDaysIndex(file, arch).days(4, NOW);
    expect(before.map((d) => d.workingMs)).toEqual([2 * H, 0, H, 0]);
    // 今天還沒結束、不封存；過去三天都封存了
    expect([...readDaysArchive(arch).keys()].sort()).toEqual([localDateKey(D1), localDateKey(D2), localDateKey(D3)]);

    // 輪替：舊事件全沒了，只剩今天的
    await writeFile(file, line(ev(D4 + H, null, "working")));
    const after = await new HistoryDaysIndex(file, arch).days(4, NOW);
    expect(after.slice(0, 3).map((d) => d.workingMs)).toEqual([2 * H, 0, H]);
    expect(after[3]!.workingMs).toBe(4 * H);
  });

  it("歷史不完整的日子（最早的事件晚於當天 00:00）不封存；結束不到 ARCHIVE_GRACE_MS 也不封存", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-arch-"));
    const file = join(dir, "history.jsonl");
    const arch = join(dir, "days-archive.json");
    await writeFile(file, [ev(D2 + H, null, "working"), ev(D2 + 2 * H, "working", "idle")].map(line).join(""));
    await new HistoryDaysIndex(file, arch).days(3, D4 + ARCHIVE_GRACE_MS - 1);
    // D2 不完整（最早事件在 D2 01:00）；D3 完整但 D3 結束（D4 00:00）還不到 1 小時
    expect(readDaysArchive(arch).size).toBe(0);
    await new HistoryDaysIndex(file, arch).days(3, D4 + ARCHIVE_GRACE_MS);
    expect([...readDaysArchive(arch).keys()]).toEqual([localDateKey(D3)]);
  });

  it("沒有新封存就不寫檔；超過保留天數的被丟掉；壞檔／不合法的條目被忽略", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-arch-"));
    const file = join(dir, "history.jsonl");
    const arch = join(dir, "days-archive.json");
    const ok = { since: D1, workingMs: 5, waitingMs: 0, subagents: { count: 0, totalMs: 0 } };
    await writeFile(arch, JSON.stringify({ version: 1, days: { "2020-01-01": ok, [localDateKey(D1)]: ok, "bad-date": ok, [localDateKey(D2)]: { ...ok, workingMs: -1 } } }));
    const m = readDaysArchive(arch);
    expect([...m.keys()].sort()).toEqual(["2020-01-01", localDateKey(D1)]);
    await writeFile(file, [ev(D1 - H, null, "idle")].map(line).join(""));
    await new HistoryDaysIndex(file, arch).days(4, NOW);
    const saved = JSON.parse(await readFile(arch, "utf8")) as { days: Record<string, unknown> };
    expect(saved.days["2020-01-01"]).toBeUndefined();
    expect(Object.keys(saved.days).every((k) => k >= localDateKey(D1 - ARCHIVE_RETENTION_DAYS * 24 * H))).toBe(true);
    // 封存值優先於重新計算
    expect((saved.days[localDateKey(D1)] as { workingMs: number }).workingMs).toBe(5);
    await writeFile(arch, "{broken");
    expect(readDaysArchive(arch).size).toBe(0);
    expect(readDaysArchive(null).size).toBe(0);
  });

  it("archivePending：不用打開多日檢視也會封存", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-arch-"));
    const file = join(dir, "history.jsonl");
    const arch = join(dir, "days-archive.json");
    await writeFile(file, [ev(D1 - H, null, "idle"), ev(D2 + H, "idle", "working"), ev(D2 + 2 * H, "working", "idle")].map(line).join(""));
    await new HistoryDaysIndex(file, arch).archivePending(NOW);
    expect(readDaysArchive(arch).get(localDateKey(D2))?.workingMs).toBe(H);
  });

  it("視窗最舊的那天（缺前一天延續的狀態）不封存", async () => {
    dir = await mkdtemp(join(tmpdir(), "aim-arch-"));
    const file = join(dir, "history.jsonl");
    const arch = join(dir, "days-archive.json");
    const oldest = dayStartOffset(NOW, -(MAX_SUMMARY_DAYS - 1));
    // 前一天 23:00 開始工作、做到最舊那天 02:00：最舊那天前段的 working 在過濾後看不到
    await writeFile(file, [ev(oldest - 2 * H, null, "idle"), ev(oldest - H, "idle", "working"), ev(oldest + 2 * H, "working", "idle")].map(line).join(""));
    await new HistoryDaysIndex(file, arch).archivePending(NOW);
    const m = readDaysArchive(arch);
    expect(m.has(localDateKey(oldest))).toBe(false);
    // 隔天之後的照常封存
    expect(m.has(localDateKey(dayStartOffset(NOW, -(MAX_SUMMARY_DAYS - 2))))).toBe(true);
  });
});
