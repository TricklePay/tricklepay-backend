import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const streamsRepo = vi.hoisted(() => ({
  listTokens: vi.fn(),
}));

vi.mock("../../src/repositories/streams.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/repositories/streams.js")>();
  return {
    ...actual,
    ...streamsRepo,
  };
});

const { streamRoutes } = await import("../../src/routes/streams.js");
const { registerErrorHandlers } = await import("../../src/error-handlers.js");
const { encodeTokenCursor } = await import("../../src/repositories/streams.js");
const { buildServer } = await import("../../src/server.js");

async function getTokens(query = "") {
  const app = Fastify();
  registerErrorHandlers(app);
  await app.register(streamRoutes);
  const response = await app.inject({ method: "GET", url: `/tokens${query}` });
  await app.close();
  return response;
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GET /tokens", { timeout: 20000 }, () => {
  it("returns an empty page when no streams exist", async () => {
    streamsRepo.listTokens.mockResolvedValue([]);
    const response = await getTokens();

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.json()).toEqual({ tokens: [], limit: 50 });
    expect(streamsRepo.listTokens).toHaveBeenCalledWith({ limit: 51 });
  });

  it("returns each distinct token with its count and totalAmount", async () => {
    const mockData = [
      {
        token: "CA111111111111111111111111111111111111111111111111111111",
        count: 5,
        totalStreamed: "5000000000",
        totalAmount: "5000000000",
        total: "5000000000",
      },
      {
        token: "CB222222222222222222222222222222222222222222222222222222",
        count: 2,
        totalStreamed: "1234567890",
        totalAmount: "1234567890",
        total: "1234567890",
      },
    ];
    streamsRepo.listTokens.mockResolvedValue(mockData);

    const response = await getTokens();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ tokens: mockData, limit: 50 });
  });

  it("ensures amounts are exact strings preserving uint128 precision", async () => {
    const maxUint128 = "340282366920938463463374607431768211455";
    const largeAmount = "18446744073709551616";
    const mockData = [
      {
        token: "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7",
        count: 1,
        totalStreamed: maxUint128,
        totalAmount: maxUint128,
        total: maxUint128,
      },
      {
        token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
        count: 10,
        totalStreamed: largeAmount,
        totalAmount: largeAmount,
        total: largeAmount,
      },
    ];
    streamsRepo.listTokens.mockResolvedValue(mockData);

    const response = await getTokens();

    expect(response.statusCode).toBe(200);
    const body = response.json().tokens;
    expect(body).toHaveLength(2);
    expect(typeof body[0].totalAmount).toBe("string");
    expect(body[0].totalAmount).toBe(maxUint128);
    expect(body[0].totalStreamed).toBe(maxUint128);
    expect(typeof body[1].totalAmount).toBe("string");
    expect(body[1].totalAmount).toBe(largeAmount);
    expect(body[0].total).toBe(body[0].totalAmount);
  });

  it("bounds the page with limit and returns nextCursor when more tokens exist", async () => {
    const make = (token: string) => ({ token, count: 1, totalStreamed: "1", totalAmount: "1", total: "1" });
    streamsRepo.listTokens.mockResolvedValue([make("CA1"), make("CA2"), make("CA3")]);

    const response = await getTokens("?limit=2");
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listTokens).toHaveBeenCalledWith({ limit: 3 });
    const body = response.json();
    expect(body.tokens.map((t: { token: string }) => t.token)).toEqual(["CA1", "CA2"]);
    expect(body.limit).toBe(2);
    expect(body.nextCursor).toBe(encodeTokenCursor("CA2"));
  });

  it("omits nextCursor on the last page", async () => {
    const make = (token: string) => ({ token, count: 1, totalStreamed: "1", totalAmount: "1", total: "1" });
    streamsRepo.listTokens.mockResolvedValue([make("CA3")]);

    const response = await getTokens(`?limit=2&cursor=${encodeTokenCursor("CA2")}`);
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listTokens).toHaveBeenCalledWith({ limit: 3, after: "CA2" });
    expect(response.json()).not.toHaveProperty("nextCursor");
  });

  it("caps limit at 100 like the stream list", async () => {
    streamsRepo.listTokens.mockResolvedValue([]);
    const response = await getTokens("?limit=500");
    expect(response.statusCode).toBe(200);
    expect(response.json().limit).toBe(100);
    expect(streamsRepo.listTokens).toHaveBeenCalledWith({ limit: 101 });
  });

  it.each(["?limit=abc", "?limit=-1", "?limit=0", "?cursor=not-a-cursor", `?cursor=${Buffer.from("{}").toString("base64url")}`])(
    "returns 400 for %s",
    async (query) => {
      const response = await getTokens(query);
      expect(response.statusCode).toBe(400);
      expect(streamsRepo.listTokens).not.toHaveBeenCalled();
    },
  );

  it("returns public cache-control header", async () => {
    streamsRepo.listTokens.mockResolvedValue([]);
    const response = await getTokens();

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("public, max-age=30");
  });

  it("appears in the OpenAPI document", async () => {
    const app = await buildServer();
    await app.register(streamRoutes);
    await app.ready();

    const response = await app.inject({ method: "GET", url: "/docs/json" });
    await app.close();

    expect(response.statusCode).toBe(200);
    const spec = response.json() as { paths?: Record<string, { get?: unknown }> };
    expect(spec.paths).toHaveProperty("/tokens");
    expect(spec.paths?.["/tokens"]).toHaveProperty("get");
  });
});
