import { describe, expect, it } from "vitest";

import { tokenMatches } from "../../src/lib/token-compare.js";

describe("tokenMatches", () => {
  it("accepts equal tokens", () => {
    expect(tokenMatches("a".repeat(32), "a".repeat(32))).toBe(true);
  });

  it("rejects unequal tokens of the same length", () => {
    expect(tokenMatches("a".repeat(32), "b".repeat(32))).toBe(false);
  });

  it("rejects tokens of a different length without throwing", () => {
    expect(tokenMatches("short", "a".repeat(32))).toBe(false);
    expect(tokenMatches("a".repeat(64), "a".repeat(32))).toBe(false);
  });
});
