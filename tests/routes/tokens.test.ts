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
const { buildServer } = await import("../../src/server.js");

async function getTokens(
  urlOrHeaders: string | Record<string, string> = "/tokens",
  tokenListCacheTtlMs = 2000,
) {
  const url = typeof urlOrHeaders === "string" ? urlOrHeaders : "/tokens";
  const headers = typeof urlOrHeaders === "string" ? {} : urlOrHeaders;
  const app = Fastify();
  await app.register(streamRoutes, { tokenListCacheTtlMs });
  const response = await app.inject({ method: "GET", url, headers });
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
  it("returns an empty array when no streams exist", async () => {
    streamsRepo.listTokens.mockResolvedValue([]);
    const response = await getTokens();

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.json()).toEqual([]);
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
    expect(response.json()).toEqual(mockData);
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
    const body = response.json();
    expect(body).toHaveLength(2);
    expect(typeof body[0].totalAmount).toBe("string");
    expect(body[0].totalAmount).toBe(maxUint128);
    expect(body[0].totalStreamed).toBe(maxUint128);
    expect(typeof body[1].totalAmount).toBe("string");
    expect(body[1].totalAmount).toBe(largeAmount);
    expect(body[0].total).toBe(body[0].totalAmount);
  });

  it("returns public cache-control header", async () => {
    streamsRepo.listTokens.mockResolvedValue([]);
    const response = await getTokens();

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toContain("public, max-age=");
  });

  it("filters aggregation by sender", async () => {
    streamsRepo.listTokens.mockResolvedValue([]);
    const sender = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const response = await getTokens(`/tokens?sender=${sender}`, 0);

    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listTokens).toHaveBeenCalledWith({ sender });
  });

  it("filters aggregation by recipient", async () => {
    streamsRepo.listTokens.mockResolvedValue([]);
    const recipient = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
    const response = await getTokens(`/tokens?recipient=${recipient}`, 0);

    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listTokens).toHaveBeenCalledWith({ recipient });
  });

  it("bypasses the server cache when TTL is zero", async () => {
    streamsRepo.listTokens.mockResolvedValueOnce([{ token: "A", count: 1, totalStreamed: "1", totalAmount: "1", total: "1" }]);
    streamsRepo.listTokens.mockResolvedValueOnce([{ token: "B", count: 1, totalStreamed: "2", totalAmount: "2", total: "2" }]);

    const app = Fastify();
    await app.register(streamRoutes, { tokenListCacheTtlMs: 0 });
    const first = await app.inject({ method: "GET", url: "/tokens" });
    const second = await app.inject({ method: "GET", url: "/tokens" });
    await app.close();

    expect(first.json()).not.toEqual(second.json());
    expect(streamsRepo.listTokens).toHaveBeenCalledTimes(2);
  });

  it("serves a cached token list within the TTL", async () => {
    streamsRepo.listTokens.mockResolvedValue([
      { token: "A", count: 1, totalStreamed: "1", totalAmount: "1", total: "1" },
    ]);
    const app = Fastify();
    await app.register(streamRoutes, { tokenListCacheTtlMs: 2000 });
    const first = await app.inject({ method: "GET", url: "/tokens" });
    const second = await app.inject({ method: "GET", url: "/tokens" });
    await app.close();

    expect(first.json()).toEqual(second.json());
    expect(streamsRepo.listTokens).toHaveBeenCalledTimes(1);
  });

  it("returns a weak ETag derived from the response body", async () => {
    streamsRepo.listTokens.mockResolvedValue([]);
    const response = await getTokens();

    expect(response.statusCode).toBe(200);
    const etag = response.headers["etag"] as string;
    expect(etag).toMatch(/^W\/"[0-9a-f]{64}"$/);
  });

  it("returns 304 when If-None-Match matches the current ETag", async () => {
    streamsRepo.listTokens.mockResolvedValue([]);
    const first = await getTokens();
    const etag = first.headers["etag"] as string;

    const second = await getTokens({ "if-none-match": etag });
    expect(second.statusCode).toBe(304);
    expect(second.body).toBe("");
  });

  it("returns 304 for the wildcard validator *", async () => {
    streamsRepo.listTokens.mockResolvedValue([]);
    const response = await getTokens({ "if-none-match": "*" });
    expect(response.statusCode).toBe(304);
  });

  it("returns 200 when If-None-Match does not match", async () => {
    streamsRepo.listTokens.mockResolvedValue([]);
    const response = await getTokens({ "if-none-match": '"stale-tag"' });
    expect(response.statusCode).toBe(200);
    expect(response.headers["etag"]).toBeDefined();
  });

  it("returns different ETags for different bodies", async () => {
    streamsRepo.listTokens.mockResolvedValue([]);
    const empty = await getTokens();

    streamsRepo.listTokens.mockResolvedValue([
      { token: "CTOKEN", count: 1, totalStreamed: "1", totalAmount: "1", total: "1" },
    ]);
    const withData = await getTokens();

    expect(empty.headers["etag"]).not.toBe(withData.headers["etag"]);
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
