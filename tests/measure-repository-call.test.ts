import { afterEach, describe, expect, it, vi } from "vitest";

import { measureRepositoryCall } from "../src/db.js";
import { repositoryQueryDuration } from "../src/metrics.js";

describe("measureRepositoryCall (#947)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("records duration metric with function label on success", async () => {
    const spy = vi.spyOn(repositoryQueryDuration, "observe");
    const result = await measureRepositoryCall("getStream", async () => "ok");
    expect(result).toBe("ok");
    expect(spy).toHaveBeenCalledWith({ function: "getStream" }, expect.any(Number));
  });

  it("records duration metric even when the operation rejects", async () => {
    const spy = vi.spyOn(repositoryQueryDuration, "observe");
    await expect(
      measureRepositoryCall("listStreams", async () => {
        throw new Error("db error");
      }),
    ).rejects.toThrow("db error");
    expect(spy).toHaveBeenCalledWith({ function: "listStreams" }, expect.any(Number));
  });
});
