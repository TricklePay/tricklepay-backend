import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyReply, FastifyRequest } from "fastify";
import { createRateLimiterHook, rateLimitClientKey } from "../src/rate-limiter.js";

describe("rateLimitClientKey (#886)", () => {
  it("keys IPv6 addresses by their /64 prefix by default", () => {
    expect(rateLimitClientKey("2001:db8:1:2::10")).toBe("2001:db8:1:2:0:0:0:0/64");
    expect(rateLimitClientKey("2001:db8:1:2:ffff:ffff:ffff:1")).toBe("2001:db8:1:2:0:0:0:0/64");
    expect(rateLimitClientKey("2001:db8:1:3::10")).toBe("2001:db8:1:3:0:0:0:0/64");
  });

  it("normalizes equivalent spellings to one key", () => {
    expect(rateLimitClientKey("2001:0DB8:0001:0002:0000:0000:0000:0010")).toBe(
      rateLimitClientKey("2001:db8:1:2::10"),
    );
    expect(rateLimitClientKey("fe80::1%eth0")).toBe("fe80:0:0:0:0:0:0:0/64");
  });

  it("honours a configurable prefix length, including bit-level masks", () => {
    expect(rateLimitClientKey("2001:db8:1:2::10", 48)).toBe("2001:db8:1:0:0:0:0:0/48");
    expect(rateLimitClientKey("2001:db8:1:2ff::1", 56)).toBe("2001:db8:1:200:0:0:0:0/56");
    expect(rateLimitClientKey("2001:db8:12ff::1", 40)).toBe("2001:db8:1200:0:0:0:0:0/40");
    expect(rateLimitClientKey("2001:db8::1", 128)).toBe("2001:db8:0:0:0:0:0:1/128");
  });

  it("leaves IPv4 and IPv4-mapped addresses unchanged", () => {
    expect(rateLimitClientKey("203.0.113.7")).toBe("203.0.113.7");
    expect(rateLimitClientKey("::ffff:203.0.113.7")).toBe("::ffff:203.0.113.7");
    expect(rateLimitClientKey("::ffff:cb00:7107")).toBe("::ffff:cb00:7107");
  });

  it("leaves values that are not IP addresses unchanged", () => {
    expect(rateLimitClientKey("unknown")).toBe("unknown");
    expect(rateLimitClientKey("")).toBe("");
  });
});

describe("rate limiter hook with IPv6 clients (#886)", () => {
  const limits = { max: 2, windowMs: 60_000 };
  const hook = (ipv6PrefixLength?: number) =>
    createRateLimiterHook({
      groups: { detail: limits, list: limits, summary: limits, default: limits },
      maxTrackedClients: 100,
      allowlist: [],
      ipv6PrefixLength,
    });

  function call(limiter: ReturnType<typeof hook>, ip: string) {
    const reply = {
      statusCode: 200,
      header: vi.fn().mockReturnThis(),
      code(status: number) {
        this.statusCode = status;
        return this;
      },
      status(status: number) {
        this.statusCode = status;
        return this;
      },
      type: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
    };
    const request = { ip, raw: { url: "/v1/streams/1" }, id: "req-1", headers: {}, log: { warn: vi.fn() } };
    return limiter(request as unknown as FastifyRequest, reply as unknown as FastifyReply).then(
      () => reply.statusCode,
    );
  }

  afterEach(() => vi.restoreAllMocks());

  it("shares one budget across addresses of the same /64", async () => {
    const limiter = hook();
    expect(await call(limiter, "2001:db8:1:2::1")).toBe(200);
    expect(await call(limiter, "2001:db8:1:2::2")).toBe(200);
    expect(await call(limiter, "2001:db8:1:2::3")).toBe(429);
    // A different /64 has its own budget.
    expect(await call(limiter, "2001:db8:1:3::1")).toBe(200);
  });

  it("keeps counting IPv4 clients per address", async () => {
    const limiter = hook();
    expect(await call(limiter, "203.0.113.1")).toBe(200);
    expect(await call(limiter, "203.0.113.1")).toBe(200);
    expect(await call(limiter, "203.0.113.1")).toBe(429);
    expect(await call(limiter, "203.0.113.2")).toBe(200);
    expect(await call(limiter, "::ffff:203.0.113.3")).toBe(200);
  });

  it("counts per address when the prefix is 128", async () => {
    const limiter = hook(128);
    for (let i = 1; i <= 3; i++) expect(await call(limiter, `2001:db8::${i}`)).toBe(200);
  });
});
