import { describe, expect, it } from "vitest";
import { formatAmount, formatDuration, formatFlops, formatUnix, parseAmount, shortHash } from "@/lib/format";

describe("amounts", () => {
  it("formats without rounding up", () => {
    expect(formatAmount(1234567_999999999999999999n)).toBe("1,234,567.9999");
    expect(formatAmount("0")).toBe("0");
    expect(formatAmount(1n)).toBe("<0.0001");
    expect(formatAmount(1n, { maxFraction: 0 })).toBe("<1");
    expect(formatAmount(-1_500000n, { decimals: 6, symbol: "USDG" })).toBe("-1.5 USDG");
    expect(formatAmount(null)).toBe("—");
  });
  it("parses only plain decimals that fit", () => {
    expect(parseAmount("1,234.5")).toBe(1234_500000000000000000n);
    expect(parseAmount(".5", 6)).toBe(500000n);
    expect(parseAmount("5.")).toBe(5n * 10n ** 18n);
    for (const bad of ["", ".", "-1", "1e5", "0x10", "1.2.3", "abc", "1,5"]) expect(parseAmount(bad)).toBeNull();
    expect(parseAmount("0.1234567", 6)).toBeNull();
  });
});
it("formats other values", () => {
  expect(formatFlops("1230000000000")).toBe("1.23 TFLOPs");
  expect(formatFlops(999)).toBe("999 FLOPs");
  expect(formatUnix(1700000000)).toBe("2023-11-14 22:13 UTC");
  expect(formatUnix(0)).toBe("—");
  expect(formatDuration(93784)).toBe("1d 2h");
  expect(formatDuration(3605)).toBe("1h");
  expect(shortHash("0x1234567890abcdef1234")).toBe("0x1234…1234");
});
