import { describe, expect, it } from "vitest";

import { validateStartLedger } from "../src/config.js";

describe("validateStartLedger (#945)", () => {
  it("allows startLedger equal to, below, zero, and negative relative to chainHead", () => {
    expect(() => validateStartLedger(100, 100)).not.toThrow();
    expect(() => validateStartLedger(99, 100)).not.toThrow();
    expect(() => validateStartLedger(0, 100)).not.toThrow();
    expect(() => validateStartLedger(-1, 100)).not.toThrow();
  });

  it("throws a clear error when startLedger is one above chainHead", () => {
    expect(() => validateStartLedger(101, 100)).toThrow(
      /INDEXER_START_LEDGER 101 is beyond the chain head 100/,
    );
  });
});
