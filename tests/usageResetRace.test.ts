import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** stat 被呼叫的當下可以先動檔案：模擬「掃描途中另一個檔又被取代」 */
const hook: { onStat?: (path: string) => void; onOpen?: (path: string) => void } = {};
vi.mock("node:fs/promises", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...orig,
    stat: (async (p: Parameters<typeof orig.stat>[0], ...rest: unknown[]) => {
      hook.onStat?.(String(p));
      return (orig.stat as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof orig.stat,
    open: (async (p: Parameters<typeof orig.open>[0], ...rest: unknown[]) => {
      hook.onOpen?.(String(p));
      return (orig.open as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof orig.open,
  };
});

const { createTranscriptUsageReader, encodeProjectDir, REBUILD_BACKOFF_MS } = await import("@server/collectors/claudeUsage.js");

const SID = "aaaaaaaa-1111-2222-3333-444444444444";
const asst = (id: string, input: number): string =>
  JSON.stringify({ type: "assistant", message: { id, model: "claude-sonnet-4-6", role: "assistant", content: [], usage: { input_tokens: input } } });

describe("transcript 重讀途中另一個檔又被取代", () => {
  let root: string;
  const cwd = "C:\\lab\\proj";
  let file: string;
  let sub: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "aimon-race-"));
    const dir = join(root, encodeProjectDir(cwd));
    await mkdir(join(dir, SID, "subagents"), { recursive: true });
    file = join(dir, `${SID}.jsonl`);
    sub = join(dir, SID, "subagents", "agent-a1.jsonl");
  });
  afterEach(async () => {
    hook.onStat = undefined;
    hook.onOpen = undefined;
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it("主檔與 subagent 檔接連變小：回傳完整的重讀結果，不回傳只讀一半的總量", async () => {
    const r = createTranscriptUsageReader(root);
    await writeFile(file, [asst("m1", 10), asst("m2", 20)].join("\n") + "\n");
    await writeFile(sub, [asst("s1", 100), asst("s2", 200)].join("\n") + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(330);

    // 主檔被取代（變小）→ 第 0 輪重設；第 1 輪讀 subagent 檔前它也被取代（變小）
    await writeFile(file, asst("m9", 1) + "\n");
    let subStats = 0;
    hook.onStat = (p) => {
      if (p !== sub) return;
      subStats += 1;
      if (subStats === 2) writeFileSync(sub, asst("s9", 5) + "\n");
    };
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(6);
  });

  it("重設後讀取出錯（例如檔案正被取代時 EBUSY）：回傳上次完整的結果，連續出錯也一樣；之後恢復完整", async () => {
    let clock = 1_000_000;
    const r = createTranscriptUsageReader(root, { now: () => clock });
    await writeFile(file, [asst("m1", 10), asst("m2", 20)].join("\n") + "\n");
    await writeFile(sub, [asst("s1", 100), asst("s2", 200)].join("\n") + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(330);

    // 主檔被取代（變小）→ 重設；接著讀 subagent 檔時出錯
    await writeFile(file, asst("m9", 1) + "\n");
    hook.onOpen = (p) => {
      if (p === sub) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(330);
    // 退避期過後再試、又出錯：仍是上次完整的結果，不是空的
    clock += 60 * REBUILD_BACKOFF_MS;
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(330);

    hook.onOpen = undefined;
    clock += 60 * REBUILD_BACKOFF_MS;
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(301);
  });
});

describe("transcript 被換成一樣大或更大的檔案", () => {
  let root: string;
  const cwd = "C:\\lab\\proj";
  let file: string;
  let sub: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "aimon-replace-"));
    const dir = join(root, encodeProjectDir(cwd));
    await mkdir(join(dir, SID, "subagents"), { recursive: true });
    file = join(dir, `${SID}.jsonl`);
    sub = join(dir, SID, "subagents", "agent-a1.jsonl");
  });
  afterEach(async () => {
    hook.onStat = undefined;
    hook.onOpen = undefined;
    await rm(root, { recursive: true, force: true });
  });

  it("主檔被換成更大的另一份：只算新檔的訊息", async () => {
    const r = createTranscriptUsageReader(root);
    await writeFile(file, [asst("m1", 10), asst("m2", 20)].join("\n") + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(30);

    await writeFile(file, [asst("n1", 1000), asst("n2", 2000), asst("n3", 3000)].join("\n") + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(6000);
  });

  it("主檔被換成一樣大的另一份：只算新檔的訊息", async () => {
    const r = createTranscriptUsageReader(root);
    await writeFile(file, [asst("m1", 11), asst("m2", 22)].join("\n") + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(33);

    await writeFile(file, [asst("x1", 44), asst("x2", 55)].join("\n") + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(99);
  });

  it("subagent 檔被換成更大的另一份：只算新檔的訊息", async () => {
    const r = createTranscriptUsageReader(root);
    await writeFile(file, asst("m1", 1) + "\n");
    await writeFile(sub, asst("s1", 100) + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(101);

    await writeFile(sub, [asst("t1", 500), asst("t2", 600)].join("\n") + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(1101);
  });

  it("單純往後追加：照常累加，不重讀也不重複算", async () => {
    const r = createTranscriptUsageReader(root);
    await writeFile(file, [asst("m1", 10), asst("m2", 20)].join("\n") + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(30);
    await writeFile(file, [asst("m1", 10), asst("m2", 20), asst("m3", 40)].join("\n") + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(70);
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(70);
  });

  it("stat 之前就被換成另一份：不混用新舊內容", async () => {
    const r = createTranscriptUsageReader(root);
    await writeFile(file, [asst("m1", 10), asst("m2", 20)].join("\n") + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(30);

    await writeFile(file, [asst("m1", 10), asst("m2", 20), asst("m3", 40)].join("\n") + "\n");
    let swapped = false;
    hook.onStat = (p) => {
      if (p !== file || swapped) return;
      swapped = true;
      writeFileSync(file, [asst("n1", 1000), asst("n2", 2000), asst("n3", 3000), asst("n4", 4000)].join("\n") + "\n");
    };
    const got = (await r.read(SID, cwd)).usage?.inputTokens;
    expect([10000, 30]).toContain(got);
    hook.onStat = undefined;
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(10000);
  });

  it("讀新增段時才被換成開頭相同的另一份：不混用新舊內容，之後收斂到新檔", async () => {
    const r = createTranscriptUsageReader(root);
    // 共同的第一行超過指紋長度：開頭 256 bytes 新舊相同（實際改寫同一個 session 檔時常見）
    const header = JSON.stringify({ type: "summary", summary: "x".repeat(400) });
    await writeFile(file, [header, asst("m1", 10), asst("m2", 20)].join("\n") + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(30);

    // 追加一行超過 256 bytes 的訊息；stat 看到變大後，讀新增段的 open 之前被換成另一份
    const pad = "y".repeat(400);
    const bigAsst = (id: string, input: number): string =>
      JSON.stringify({ type: "assistant", message: { id, model: "claude-sonnet-4-6", role: "assistant", content: [{ type: "text", text: pad }], usage: { input_tokens: input } } });
    await writeFile(file, [header, asst("m1", 10), asst("m2", 20), bigAsst("m3", 40)].join("\n") + "\n");
    let opens = 0;
    hook.onOpen = (p) => {
      if (p !== file) return;
      opens += 1;
      if (opens === 2) writeFileSync(file, [header, bigAsst("n1", 1000), bigAsst("n2", 2000), bigAsst("n3", 3000)].join("\n") + "\n");
    };
    const got = (await r.read(SID, cwd)).usage?.inputTokens;
    expect([6000, 30, 70]).toContain(got);
    hook.onOpen = undefined;
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(6000);
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(6000);
  });
});

describe("讀取成本與重建退避", () => {
  let root: string;
  const cwd = "C:\\lab\\proj";
  let file: string;
  let sub: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "aimon-cost-"));
    const dir = join(root, encodeProjectDir(cwd));
    await mkdir(join(dir, SID, "subagents"), { recursive: true });
    file = join(dir, `${SID}.jsonl`);
    sub = join(dir, SID, "subagents", "agent-a1.jsonl");
  });
  afterEach(async () => {
    hook.onStat = undefined;
    hook.onOpen = undefined;
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it("檔案沒變（大小與 mtime 都一樣）：不開檔核對", async () => {
    const r = createTranscriptUsageReader(root);
    await writeFile(file, [asst("m1", 10), asst("m2", 20)].join("\n") + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(30);
    let opens = 0;
    hook.onOpen = (p) => {
      if (p === file) opens += 1;
    };
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(30);
    expect(opens).toBe(0);
  });

  it("一直被改寫、重讀放棄後：退避期內不再整份重讀，過了才再試", async () => {
    let clock = 1_000_000;
    const r = createTranscriptUsageReader(root, { now: () => clock });
    await writeFile(file, [asst("m1", 10), asst("m2", 20)].join("\n") + "\n");
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(30);

    // 每次 stat 主檔就換成另一份 → 每一輪都重設，讀不完
    let flip = 0;
    hook.onStat = (p) => {
      if (p !== file) return;
      flip += 1;
      writeFileSync(file, asst(`c${flip}`, flip) + "\n");
    };
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(30);

    let stats = 0;
    hook.onStat = (p) => {
      if (p === file) stats += 1;
    };
    clock += 1;
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(30);
    expect(stats).toBe(0);

    hook.onStat = undefined;
    await writeFile(file, [asst("z1", 7), asst("z2", 8)].join("\n") + "\n");
    clock += 60 * REBUILD_BACKOFF_MS;
    expect((await r.read(SID, cwd)).usage?.inputTokens).toBe(15);
  });

  it("subagent 檔的訊息沒帶 isSidechain：也不會蓋掉主 session 的 context", async () => {
    const r = createTranscriptUsageReader(root);
    await writeFile(file, asst("m1", 1000) + "\n");
    await writeFile(sub, asst("s1", 5) + "\n");
    const u = (await r.read(SID, cwd)).usage;
    expect(u?.inputTokens).toBe(1005);
    expect(u?.contextTokens).toBe(1000);
  });
});
