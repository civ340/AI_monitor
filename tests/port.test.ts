import { describe, it, expect } from "vitest";
import { DEFAULT_PORT, parsePort } from "@server/port.js";

describe("parsePort（AIM_PORT）", () => {
  it("沒設或空字串 → 4321", () => {
    expect(parsePort(undefined)).toBe(DEFAULT_PORT);
    expect(parsePort("")).toBe(4321);
    expect(parsePort("  ")).toBe(4321);
  });
  it("合法值照用（前後空白可）", () => {
    expect(parsePort("4322")).toBe(4322);
    expect(parsePort(" 8080 ")).toBe(8080);
    expect(parsePort("65535")).toBe(65535);
  });
  it("不合法直接丟錯，不默默退回預設", () => {
    for (const bad of ["80", "1023", "65536", "abc", "4321.5", "-1", "0x10e1", "4321abc", "1e4"]) {
      expect(() => parsePort(bad), bad).toThrow(/AIM_PORT/);
    }
  });
});
