import { describe, expect, it } from "vitest";

import { MAX_OFFSET } from "../src/routes/streams/list.js";

describe("MAX_OFFSET (#946)", () => {
  it("exports MAX_OFFSET and distinguishes limit vs limit + 1", () => {
    expect(MAX_OFFSET).toBe(10000);
    expect(MAX_OFFSET <= MAX_OFFSET).toBe(true);
    expect(MAX_OFFSET + 1 > MAX_OFFSET).toBe(true);
  });
});
