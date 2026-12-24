import { describe, expect, it, vi } from "vitest";

import { createRateLimiterHook } from "../src/rate-limiter.js";
import { renderMetrics } from "../src/metrics.js";

function makeHook(maxTrackedClients = 2, max = 1) {
  return createRateLimiterHook({
    groups: {
      detail: { max, windowMs: 60_000 },
      list: { max, windowMs: 60_000 },
      summary: { max, windowMs: 60_000 },
      default: { max, windowMs: 60_000 },
    },
    maxTrackedClients,
    allowlist: [],
  });
}

function makeRequest(ip: string, url = "/other") {
  return { ip, id: `request-${ip}`, raw: { url } } as any;
}

function makeReply() {
  const reply = {
    header: vi.fn().mockReturnThis(),
    status: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
  };
  return reply as any;
}

describe("rate limiter client tracking", () => {
  it("evicts the least recently used client while retaining an active client", async () => {
    const hook = makeHook();

    await hook(makeRequest("early"), makeReply());
    await hook(makeRequest("idle"), makeReply());
    // Refresh early so idle becomes the least recently used client.
    const activeReply = makeReply();
    await hook(makeRequest("early"), activeReply);
    expect(activeReply.status).toHaveBeenCalledWith(429);

    await hook(makeRequest("new"), makeReply());

    // The active client remains tracked and its original counter is intact.
    const retainedReply = makeReply();
    await hook(makeRequest("early"), retainedReply);
    expect(retainedReply.status).toHaveBeenCalledWith(429);

    // The idle client was evicted and starts a fresh window when it returns.
    const evictedReply = makeReply();
    await hook(makeRequest("idle"), evictedReply);
    expect(evictedReply.send).not.toHaveBeenCalled();
  });

  it("records rejected requests with their bounded route group", async () => {
    const hook = makeHook(2, 1);
    await hook(makeRequest("client", "/streams/summary"), makeReply());
    const rejected = makeReply();
    await hook(makeRequest("client", "/streams/summary"), rejected);

    expect(rejected.status).toHaveBeenCalledWith(429);
    expect(renderMetrics()).toMatch(/tricklepay_rate_limited_total\{group="summary"\} [1-9]\d*/);
  });

  it("gives stream update subscriptions their own group with and without /v1", () => {
    expect(classifyRoute("/streams/42/updates")).toBe("updates");
    expect(classifyRoute("/v1/streams/42/updates")).toBe("updates");
    expect(classifyRoute("/streams/abc/updates")).toBe("default");
    expect(classifyRoute("/v1/streams/42/updates/extra")).toBe("default");
    expect(classifyRoute("/v1/streams/42/events")).toBe("detail");
  });
});
