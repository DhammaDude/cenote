import { describe, expect, it } from "vitest";

import { ada, lovelace, timeLeft } from "./format";

describe("format", () => {
  it("shows lovelace as ADA", () => {
    expect(ada(12_500_000n)).toBe("12.5");
    expect(ada(1_000_000_000n)).toBe("1,000");
    expect(ada(1n)).toBe("0.000001");
  });

  it("parses ADA strictly", () => {
    expect(lovelace("12.5")).toBe(12_500_000n);
    expect(lovelace("3")).toBe(3_000_000n);
    expect(() => lovelace("1.0000001")).toThrow();
    expect(() => lovelace("-1")).toThrow();
    expect(() => lovelace("1e6")).toThrow();
  });

  it("describes time left", () => {
    expect(timeLeft(1000, 2000)).toBe("closed");
    expect(timeLeft(30 * 60_000, 0)).toBe("30 min left");
    expect(timeLeft(5 * 86_400_000, 0)).toBe("5 days left");
  });
});
