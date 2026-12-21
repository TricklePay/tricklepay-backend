import { describe, expect, it } from "vitest";
import { classifyRoute } from "../src/rate-limiter.js";

describe("rate-limit route classification", () => {
  it("classifies every supported route in both legacy and /v1 forms", () => {
    const routes = [
      ["/streams", "list"], ["/v1/streams", "list"],
      ["/streams/42", "detail"], ["/v1/streams/42", "detail"],
      ["/streams/42/events", "detail"], ["/v1/streams/42/events", "detail"],
      ["/streams/42/schedule", "detail"], ["/v1/streams/42/schedule", "detail"],
      ["/streams/summary", "summary"], ["/v1/streams/summary", "summary"],
    ] as const;
    for (const [path, group] of routes) expect(classifyRoute(path)).toBe(group);
  });

  it("gives stream update subscriptions their own group with and without /v1", () => {
    expect(classifyRoute("/streams/42/updates")).toBe("updates");
    expect(classifyRoute("/v1/streams/42/updates")).toBe("updates");
    expect(classifyRoute("/streams/abc/updates")).toBe("default");
    expect(classifyRoute("/v1/streams/42/updates/extra")).toBe("default");
    expect(classifyRoute("/v1/streams/42/events")).toBe("detail");
  });
});
