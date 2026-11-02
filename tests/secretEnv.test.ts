import { describe, it, expect } from "vitest";
import type { ExecFileOptions } from "node:child_process";
import { isSecretEnvKey, scrubSecrets } from "@server/secretEnv.js";
import { queryProcStartWindows, type ExecFileLike } from "@server/collectors/procStart.js";

describe("scrubSecrets", () => {
  it("大小寫不拘地拿掉 AIM_LINE_* 憑證，其餘保留", () => {
    const out = scrubSecrets({
      AIM_LINE_CHANNEL_TOKEN: "secret-token",
      aim_line_to: "U0123",
      Aim_Line_Future_Secret: "x",
      Path: "C:\\Windows\\System32",
      SystemRoot: "C:\\Windows",
      PSModulePath: "m",
      NODE_OPTIONS: "keep-for-powershell",
      AIM_LINEX: "keep",
      MY_AIM_LINE_TOKEN: "keep",
      EMPTY: undefined,
    });
    expect(out).toEqual({
      Path: "C:\\Windows\\System32",
      SystemRoot: "C:\\Windows",
      PSModulePath: "m",
      NODE_OPTIONS: "keep-for-powershell",
      AIM_LINEX: "keep",
      MY_AIM_LINE_TOKEN: "keep",
    });
    expect(JSON.stringify(out)).not.toContain("secret-token");
  });

  it("不改動傳入的物件", () => {
    const env = { AIM_LINE_TO: "U0123", Path: "p" };
    scrubSecrets(env);
    expect(env).toEqual({ AIM_LINE_TO: "U0123", Path: "p" });
  });

  it("isSecretEnvKey", () => {
    expect(isSecretEnvKey("AIM_LINE_CHANNEL_TOKEN")).toBe(true);
    expect(isSecretEnvKey("aim_line_")).toBe(true);
    expect(isSecretEnvKey("AIM_LINEX")).toBe(false);
    expect(isSecretEnvKey("X_AIM_LINE_TO")).toBe(false);
  });
});

describe("queryProcStartWindows：子程序環境不含 LINE 憑證", () => {
  type Call = { file: string; args: readonly string[]; options: ExecFileOptions };

  function fakeExecFile(stdout: string, err: Error | null = null): { run: ExecFileLike; calls: Call[] } {
    const calls: Call[] = [];
    const run: ExecFileLike = (file, args, options, cb) => {
      calls.push({ file, args, options });
      cb(err, stdout, "");
      return undefined;
    };
    return { run, calls };
  }

  const env = {
    AIM_LINE_CHANNEL_TOKEN: "secret-token",
    aim_line_to: "U0123",
    Path: "C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
    SystemRoot: "C:\\Windows",
  };

  it("明確傳入 scrub 過的 env（保留 PATH／SystemRoot），並回傳 FILETIME", async () => {
    const { run, calls } = fakeExecFile("134356374864382469\r\n");
    await expect(queryProcStartWindows(1234, run, env)).resolves.toBe("134356374864382469");
    expect(calls).toHaveLength(1);
    const passed = calls[0]!.options.env;
    expect(passed).toBeDefined();
    expect(passed).toEqual({ Path: env.Path, SystemRoot: env.SystemRoot });
    expect(Object.keys(passed!).some((k) => k.toLowerCase().startsWith("aim_line_"))).toBe(false);
    expect(JSON.stringify(calls[0]!.options)).not.toContain("secret-token");
    expect(calls[0]!.file).toBe("powershell.exe");
    expect(calls[0]!.options.windowsHide).toBe(true);
  });

  it("預設 env（process.env）也會被 scrub", async () => {
    const key = "AIM_LINE_TEST_PROCSTART_SECRET";
    process.env[key] = "secret-from-process-env";
    try {
      const { run, calls } = fakeExecFile("134356374864382469");
      await queryProcStartWindows(1234, run);
      const passed = calls[0]!.options.env!;
      expect(Object.keys(passed).some((k) => k.toLowerCase().startsWith("aim_line_"))).toBe(false);
      expect(JSON.stringify(passed)).not.toContain("secret-from-process-env");
      // 其他變數照常傳（PATH 之類），powershell 才跑得起來
      expect(Object.keys(passed).length).toBeGreaterThan(0);
    } finally {
      delete process.env[key];
    }
  });

  it("失敗或輸出格式不對 → null", async () => {
    await expect(queryProcStartWindows(1, fakeExecFile("", new Error("x")).run, env)).resolves.toBeNull();
    await expect(queryProcStartWindows(1, fakeExecFile("not a number").run, env)).resolves.toBeNull();
    const throwing: ExecFileLike = () => {
      throw new Error("spawn failed");
    };
    await expect(queryProcStartWindows(1, throwing, env)).resolves.toBeNull();
  });
});
