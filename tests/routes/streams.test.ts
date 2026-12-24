import Fastify from "fastify";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Tests for stream routes: caching, filtering, pagination, ordering, and validation.

const streamsRepo = vi.hoisted(() => ({
  getStream: vi.fn(),
  listStreams: vi.fn(),
  countStreams: vi.fn(),
  aggregateStreams: vi.fn(),
}));

vi.mock("../../src/repositories/streams.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/repositories/streams.js")>();
  return {
    ...actual,
    ...streamsRepo,
  };
});

const { encodeCursor, decodeCursor } = await import("../../src/repositories/streams.js");

// Valid strkeys used to exercise address normalization.
const ACCOUNT = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const CONTRACT = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";

const { streamRoutes } = await import("../../src/routes/streams.js");

function makeStream(overrides: Record<string, unknown> = {}) {
  return {
    streamId: BigInt(42),
    sender: "GA1sender",
    recipient: "GB2recipient",
    token: "CA3token",
    totalAmount: { toString: () => "1000000" },
    withdrawn: { toString: () => "0" },
    startTime: BigInt(1700000000),
    endTime: BigInt(1700003600),
    cliffTime: BigInt(1700000000),
    cancelled: false,
    createdLedger: 100,
    updatedLedger: 200,
    lastEventId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

async function getStreamById(id: string, headers: Record<string, string> = {}, query = "") {
  const app = Fastify();
  await app.register(streamRoutes);
  const response = await app.inject({
    method: "GET",
    url: `/streams/${id}${query ? `?${query}` : ""}`,
    headers,
  });
  await app.close();
  return response;
}

async function getStreamSchedule(id: string, query = "") {
  const app = Fastify();
  await app.register(streamRoutes);
  const response = await app.inject({
    method: "GET",
    url: `/streams/${id}/schedule${query ? `?${query}` : ""}`,
  });
  await app.close();
  return response;
}

async function listRequest(
  url: string,
  options: { summaryCacheTtlMs?: number; headers?: Record<string, string> } = {},
) {
  const app = Fastify();
  await app.register(streamRoutes, options);
  const response = await app.inject({ method: "GET", url, headers: options.headers });
  await app.close();
  return response;
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

async function headStreamById(id: string, headers: Record<string, string> = {}) {
  const app = Fastify();
  await app.register(streamRoutes);
  const response = await app.inject({
    method: "HEAD",
    url: `/streams/${id}`,
    headers,
  });
  await app.close();
  return response;
}

describe("GET /streams/:id", () => {
  it("returns cache-control header", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());
    const response = await getStreamById("42");
    expect(response.headers["cache-control"]).toBe("public, max-age=30");
  });

  it("returns ETag based on updatedLedger", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream({ updatedLedger: 200 }));
    const response = await getStreamById("42");
    expect(response.headers["etag"]).toBe('"200"');
  });

  it("returns 304 when If-None-Match matches", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream({ updatedLedger: 200 }));
    const response = await getStreamById("42", { "if-none-match": '"200"' });
    expect(response.statusCode).toBe(304);
  });

  it("returns full body when If-None-Match does not match", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream({ updatedLedger: 200 }));
    const response = await getStreamById("42", { "if-none-match": '"100"' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toHaveProperty("id", "42");
  });

  it("returns full body with malformed If-None-Match header", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream({ updatedLedger: 200 }));
    const response = await getStreamById("42", { "if-none-match": "not-a-valid-etag" });
    expect(response.statusCode).toBe(200);
  });

  it("returns 404 for unknown stream", async () => {
    streamsRepo.getStream.mockResolvedValue(null);
    const response = await getStreamById("999");
    expect(response.statusCode).toBe(404);
    expect(response.headers["cache-control"]).toBeUndefined();
  });

  it("accepts a padded stream id using the shared parser", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream({ streamId: 7n }));
    const response = await getStreamById("007");
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.getStream).toHaveBeenCalledWith({ streamId: 7n });
  });

  it("includes createdLedger and updatedLedger in the stream view (#491)", async () => {
    streamsRepo.getStream.mockResolvedValue(
      makeStream({ createdLedger: 12345, updatedLedger: 67890 }),
    );
    const response = await getStreamById("42");
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.createdLedger).toBe(12345);
    expect(body.updatedLedger).toBe(67890);
  });

  it("computes derived figures as of the timestamp provided in the at query parameter (#492)", async () => {
    // Stream starts at 1000, cliff at 1500, ends at 2000, total amount 1000
    const stream = makeStream({
      totalAmount: { toString: () => "1000" },
      withdrawn: { toString: () => "100" },
      startTime: 1000n,
      cliffTime: 1500n,
      endTime: 2000n,
      cancelled: false,
    });
    streamsRepo.getStream.mockResolvedValue(stream);

    // 1. Before cliff: at=1200
    const beforeCliff = await getStreamById("42", {}, "at=1200");
    expect(beforeCliff.statusCode).toBe(200);
    const b1 = beforeCliff.json();
    expect(b1.vested).toBe("0");
    expect(b1.withdrawable).toBe("0");
    expect(b1.locked).toBe("1000");
    expect(b1.progress).toBe(0);
    expect(b1.status).toBe("streaming");

    // 2. Midway past cliff: at=1750 (750 elapsed out of 1000 => 750 vested)
    const midStream = await getStreamById("42", {}, "at=1750");
    expect(midStream.statusCode).toBe(200);
    const b2 = midStream.json();
    expect(b2.vested).toBe("750");
    expect(b2.withdrawable).toBe("650"); // 750 - 100 withdrawn
    expect(b2.locked).toBe("250");
    expect(b2.progress).toBe(7500);
    expect(b2.status).toBe("streaming");

    // 3. Past end: at=2500
    const pastEnd = await getStreamById("42", {}, "at=2500");
    expect(pastEnd.statusCode).toBe(200);
    const b3 = pastEnd.json();
    expect(b3.vested).toBe("1000");
    expect(b3.withdrawable).toBe("900"); // 1000 - 100 withdrawn
    expect(b3.locked).toBe("0");
    expect(b3.progress).toBe(10000);
    expect(b3.status).toBe("completed");
  });

  it("returns 400 for invalid at query parameter (#492)", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());

    const res1 = await getStreamById("42", {}, "at=not-a-number");
    expect(res1.statusCode).toBe(400);
    expect(res1.json().code).toBe("VALIDATION_ERROR");

    const res2 = await getStreamById("42", {}, "at=-100");
    expect(res2.statusCode).toBe(400);
    expect(res2.json().code).toBe("VALIDATION_ERROR");

    const res3 = await getStreamById("42", {}, "at=12.34");
    expect(res3.statusCode).toBe(400);
    expect(res3.json().code).toBe("VALIDATION_ERROR");
  });
});

describe("GET /streams/:id/schedule (#493)", () => {
  it("returns vesting schedule points including the cliff step", async () => {
    // 1000 total, start 1000, cliff 1500, end 2000
    const stream = makeStream({
      totalAmount: { toString: () => "1000" },
      startTime: 1000n,
      cliffTime: 1500n,
      endTime: 2000n,
    });
    streamsRepo.getStream.mockResolvedValue(stream);

    const response = await getStreamSchedule("42", "points=11");
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("public, max-age=30");

    const { points } = response.json();
    expect(Array.isArray(points)).toBe(true);
    expect(points.length).toBe(11);

    // Verify first and last points
    expect(points[0].time).toBe("1000");
    expect(points[0].amount).toBe("0");
    expect(points[0].vested).toBe("0");

    const last = points[points.length - 1];
    expect(last.time).toBe("2000");
    expect(last.amount).toBe("1000");
    expect(last.vested).toBe("1000");

    // Verify cliff point is present with correct cliff step arithmetic
    const cliffPoint = points.find((p: any) => p.time === "1500");
    expect(cliffPoint).toBeDefined();
    expect(cliffPoint.amount).toBe("500"); // (1000 * 500) / 1000 = 500
    expect(cliffPoint.vested).toBe("500");

    // Any point before cliff should be 0
    const beforeCliff = points.filter((p: any) => BigInt(p.time) < 1500n);
    for (const p of beforeCliff) {
      expect(p.amount).toBe("0");
      expect(p.vested).toBe("0");
    }
  });

  it("caps the number of points and defaults to 50", async () => {
    streamsRepo.getStream.mockResolvedValue(
      makeStream({
        totalAmount: { toString: () => "1000" },
        startTime: 1000n,
        cliffTime: 1000n,
        endTime: 2000n,
      }),
    );

    // Default count
    const defaultRes = await getStreamSchedule("42");
    expect(defaultRes.statusCode).toBe(200);
    expect(defaultRes.json().points.length).toBe(50);

    // Capped to max (100)
    const cappedRes = await getStreamSchedule("42", "points=500");
    expect(cappedRes.statusCode).toBe(200);
    expect(cappedRes.json().points.length).toBe(100);

    // Configurable lower count
    const smallRes = await getStreamSchedule("42", "points=5");
    expect(smallRes.statusCode).toBe(200);
    expect(smallRes.json().points.length).toBe(5);
  });

  it("returns 400 for invalid points parameter", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());

    const res1 = await getStreamSchedule("42", "points=abc");
    expect(res1.statusCode).toBe(400);
    expect(res1.json().code).toBe("VALIDATION_ERROR");

    const res2 = await getStreamSchedule("42", "points=-5");
    expect(res2.statusCode).toBe(400);
    expect(res2.json().code).toBe("VALIDATION_ERROR");

    const res3 = await getStreamSchedule("42", "points=0");
    expect(res3.statusCode).toBe(400);
    expect(res3.json().code).toBe("VALIDATION_ERROR");
  });

  it("returns 404 for unknown stream schedule", async () => {
    streamsRepo.getStream.mockResolvedValue(null);
    const response = await getStreamSchedule("999");
    expect(response.statusCode).toBe(404);
  });

  it("returns 400 for invalid stream id on schedule route", async () => {
    const response = await getStreamSchedule("not-an-id");
    expect(response.statusCode).toBe(400);
  });
});

describe("HEAD /streams/:id", { timeout: 20000 }, () => {
  it("returns the same status and headers as GET without a body", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream({ updatedLedger: 200 }));
    const getResponse = await getStreamById("42");
    const headResponse = await headStreamById("42");

    expect(headResponse.statusCode).toBe(getResponse.statusCode);
    expect(headResponse.statusCode).toBe(200);
    expect(headResponse.body).toBe("");
    expect(headResponse.headers["etag"]).toBe(getResponse.headers["etag"]);
    expect(headResponse.headers["cache-control"]).toBe(getResponse.headers["cache-control"]);
    expect(headResponse.headers["content-type"]).toBe(getResponse.headers["content-type"]);
    expect(headResponse.headers["content-length"]).toBe(getResponse.headers["content-length"]);
  });

  it("returns 404 without a body for an unknown id", async () => {
    streamsRepo.getStream.mockResolvedValue(null);
    const response = await headStreamById("999");

    expect(response.statusCode).toBe(404);
    expect(response.body).toBe("");
    expect(response.headers["cache-control"]).toBeUndefined();
  });

  it("returns 304 without a body when If-None-Match matches", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream({ updatedLedger: 200 }));
    const response = await headStreamById("42", { "if-none-match": '"200"' });

    expect(response.statusCode).toBe(304);
    expect(response.body).toBe("");
  });
});

describe("GET /streams", () => {
  it("returns cache-control header", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    streamsRepo.countStreams.mockResolvedValue(0);
    const response = await listRequest("/streams");
    expect(response.headers["cache-control"]).toBe("public, max-age=30");
  });

  it("returns a weak ETag derived from the response body", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [makeStream()] });
    const response = await listRequest("/streams");
    expect(response.statusCode).toBe(200);
    expect(response.headers["etag"]).toMatch(/^W\/"[0-9a-f]{64}"$/);
  });

  it("returns the same ETag for identical bodies", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [makeStream()] });
    const first = await listRequest("/streams");
    streamsRepo.listStreams.mockResolvedValue({ streams: [makeStream()] });
    const second = await listRequest("/streams");
    expect(second.headers["etag"]).toBe(first.headers["etag"]);
  });

  it("returns a different ETag when the body changes", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [makeStream()] });
    const first = await listRequest("/streams");
    streamsRepo.listStreams.mockResolvedValue({
      streams: [makeStream({ updatedLedger: 999 })],
    });
    const second = await listRequest("/streams");
    expect(second.headers["etag"]).not.toBe(first.headers["etag"]);
  });

  it("returns 304 with no body when If-None-Match matches", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [makeStream()] });
    const initial = await listRequest("/streams");

    streamsRepo.listStreams.mockResolvedValue({ streams: [makeStream()] });
    const revalidated = await listRequest("/streams", {
      headers: { "if-none-match": initial.headers["etag"] as string },
    });

    expect(revalidated.statusCode).toBe(304);
    expect(revalidated.body).toBe("");
  });

  it("returns the full body when If-None-Match does not match", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [makeStream()] });
    const response = await listRequest("/streams", {
      headers: { "if-none-match": 'W/"does-not-match"' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toHaveProperty("streams");
  });

  it("returns the full body with a malformed If-None-Match header", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [makeStream()] });
    const response = await listRequest("/streams", {
      headers: { "if-none-match": "not-a-valid-etag" },
    });
    expect(response.statusCode).toBe(200);
  });

  it("uses the documented default pagination when no params are supplied", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest("/streams");

    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 50, offset: 0 }),
    );
    expect(response.json()).toMatchObject({ limit: 50, offset: 0 });
  });

  it("trims and uppercases account address filters", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const padded = `  ${ACCOUNT.toLowerCase()} `;
    const response = await listRequest(`/streams?sender=${encodeURIComponent(padded)}`);
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ sender: ACCOUNT }),
    );
  });

  it("normalizes contract token address filters", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest(
      `/streams?token=${encodeURIComponent(CONTRACT.toLowerCase())}`,
    );
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ token: CONTRACT }),
    );
  });

  it("trims and uppercases token contract address filters", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const padded = `  ${CONTRACT.toLowerCase()} `;
    const response = await listRequest(`/streams?token=${encodeURIComponent(padded)}`);
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ token: CONTRACT }),
    );
  });

  it("rejects malformed token with standard client error", async () => {
    const response = await listRequest("/streams?token=not-an-address");
    expect(response.statusCode).toBe(400);
    expect(response.json()).toHaveProperty("code", "VALIDATION_ERROR");
    expect(response.json()).toHaveProperty("error", "invalid token address");
    expect(response.json()).toHaveProperty("requestId");
    expect(streamsRepo.listStreams).not.toHaveBeenCalled();
    expect(streamsRepo.countStreams).not.toHaveBeenCalled();
  });

  it("rejects address filters that cannot be normalized", async () => {
    const response = await listRequest("/streams?sender=not-an-address");
    expect(response.statusCode).toBe(400);
    expect(response.json()).toHaveProperty("error", "invalid sender address");
    expect(streamsRepo.listStreams).not.toHaveBeenCalled();
  });

  it("rejects empty address filters for sender, recipient, and token", async () => {
    for (const field of ["sender", "recipient", "token"] as const) {
      const response = await listRequest(`/streams?${field}=`);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toHaveProperty("code", "VALIDATION_ERROR");
      expect(response.json()).toHaveProperty("error", `invalid ${field} address`);
      expect(streamsRepo.listStreams).not.toHaveBeenCalled();
    }
  });

  it("rejects whitespace-only address filters for sender, recipient, and token", async () => {
    for (const field of ["sender", "recipient", "token"] as const) {
      const response = await listRequest(`/streams?${field}=%20%20%20`);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toHaveProperty("code", "VALIDATION_ERROR");
      expect(response.json()).toHaveProperty("error", `invalid ${field} address`);
      expect(streamsRepo.listStreams).not.toHaveBeenCalled();
    }
  });
});

describe("GET /streams token filter", () => {
  it("omits token from filter when parameter is omitted", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest("/streams");
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.not.objectContaining({ token: expect.anything() }),
    );
  });

  it("returns only matching streams for a token", async () => {
    const matches = [
      makeStream({ streamId: 1n, token: CONTRACT }),
      makeStream({ streamId: 2n, token: CONTRACT }),
    ];
    streamsRepo.listStreams.mockResolvedValue({ streams: matches });
    const response = await listRequest(`/streams?token=${CONTRACT}`);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.streams).toHaveLength(2);
    expect(body.streams.map((s: { id: string }) => s.id)).toEqual(["1", "2"]);
    expect(body).toHaveProperty("limit", 50);
    expect(body).toHaveProperty("offset", 0);
  });

  it("returns empty list for token with no streams", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest(`/streams?token=${CONTRACT}`);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.streams).toEqual([]);
  });

  it("applies token to the count query when includeTotal=true", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    streamsRepo.countStreams.mockResolvedValue(3);
    const response = await listRequest(`/streams?token=${CONTRACT}&includeTotal=true`);
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.countStreams).toHaveBeenCalledWith(
      expect.objectContaining({ token: CONTRACT }),
    );
    expect(response.json()).toHaveProperty("total", 3);
  });

  it("combines token with sender filter", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest(`/streams?sender=${ACCOUNT}&token=${CONTRACT}`);
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ sender: ACCOUNT, token: CONTRACT }),
    );
  });

  it("combines token with recipient filter", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest(`/streams?recipient=${ACCOUNT}&token=${CONTRACT}`);
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ recipient: ACCOUNT, token: CONTRACT }),
    );
  });

  it("combines token with cancelled filter", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    streamsRepo.countStreams.mockResolvedValue(1);
    const response = await listRequest(
      `/streams?token=${CONTRACT}&cancelled=true&includeTotal=true`,
    );
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ token: CONTRACT, cancelled: true }),
    );
    expect(streamsRepo.countStreams).toHaveBeenCalledWith(
      expect.objectContaining({ token: CONTRACT, cancelled: true }),
    );
  });

  it("works with pagination: limit and offset are applied alongside token", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest(`/streams?token=${CONTRACT}&limit=25&offset=50`);
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ token: CONTRACT, limit: 25, offset: 50 }),
    );
    const body = response.json();
    expect(body).toHaveProperty("limit", 25);
    expect(body).toHaveProperty("offset", 50);
  });

  it("honours the offset ceiling even when token is provided", async () => {
    const response = await listRequest(`/streams?token=${CONTRACT}&offset=10001`);
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain("offset must not exceed 10000");
    expect(streamsRepo.listStreams).not.toHaveBeenCalled();
  });
});

describe("GET /streams sender filter", () => {
  it("omits sender from filter when parameter is omitted", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest("/streams");
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.not.objectContaining({ sender: expect.anything() }),
    );
  });

  it("returns only matching streams for a sender", async () => {
    const OTHER_SENDER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const matches = [
      makeStream({ streamId: 1n, sender: ACCOUNT }),
      makeStream({ streamId: 2n, sender: ACCOUNT }),
    ];
    streamsRepo.listStreams.mockResolvedValue({ streams: matches });
    const response = await listRequest(`/streams?sender=${ACCOUNT}`);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.streams).toHaveLength(2);
    expect(body.streams.map((s: { id: string }) => s.id)).toEqual(["1", "2"]);
    expect(body).toHaveProperty("limit", 50);
    expect(body).toHaveProperty("offset", 0);
  });

  it("returns empty list for sender with no streams", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest(`/streams?sender=${ACCOUNT}`);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.streams).toEqual([]);
  });

  it("applies sender to the count query when includeTotal=true", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    streamsRepo.countStreams.mockResolvedValue(3);
    const response = await listRequest(`/streams?sender=${ACCOUNT}&includeTotal=true`);
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.countStreams).toHaveBeenCalledWith(
      expect.objectContaining({ sender: ACCOUNT }),
    );
    expect(response.json()).toHaveProperty("total", 3);
  });

  it("excludes streams from other senders when filtering by sender", async () => {
    const OTHER_SENDER = "GB64UQ4EZGQX4GZX3H2Z2H5Z3Z5Z5Z5Z5Z5Z5Z5Z5Z5Z5Z5Z5Z5Z";
    const matches = [
      makeStream({ streamId: 1n, sender: ACCOUNT }),
    ];
    streamsRepo.listStreams.mockResolvedValue({ streams: matches });
    const response = await listRequest(`/streams?sender=${ACCOUNT}`);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.streams).toHaveLength(1);
    expect(body.streams[0].sender).toBe(ACCOUNT);
  });

  it("normalizes lowercase sender address before filtering", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest(`/streams?sender=${ACCOUNT.toLowerCase()}`);
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ sender: ACCOUNT }),
    );
  });
});

describe("GET /streams offset ceiling", () => {
  it("returns 400 when the offset exceeds the ceiling", async () => {
    const response = await listRequest("/streams?offset=10001");
    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.error).toContain("offset must not exceed 10000");
    expect(streamsRepo.listStreams).not.toHaveBeenCalled();
  });

  it("accepts an offset equal to the ceiling", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest("/streams?offset=10000");
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 50, offset: 10000 }),
    );
  });

  it("leaves small offsets unchanged", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest("/streams?limit=10&offset=20");
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 10, offset: 20 }),
    );
  });
});

describe("GET /streams limit and offset validation (#561)", () => {
  it("rejects malformed limit values (hex, exponent, fractional, negative, non-numeric)", async () => {
    const badLimits = ["0x10", "1e2", "1.9", "-3", "abc", ""];
    for (const bad of badLimits) {
      const response = await listRequest(`/streams?limit=${encodeURIComponent(bad)}`);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toHaveProperty("code", "VALIDATION_ERROR");
      expect(response.json()).toHaveProperty("error", "invalid limit");
      expect(streamsRepo.listStreams).not.toHaveBeenCalled();
    }
  });

  it("rejects malformed offset values (hex, exponent, fractional, negative, non-numeric)", async () => {
    const badOffsets = ["0x10", "1e2", "1.9", "-3", "abc", ""];
    for (const bad of badOffsets) {
      const response = await listRequest(`/streams?offset=${encodeURIComponent(bad)}`);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toHaveProperty("code", "VALIDATION_ERROR");
      expect(response.json()).toHaveProperty("error", "invalid offset");
      expect(streamsRepo.listStreams).not.toHaveBeenCalled();
    }
  });

  it("still caps limit above 100 at 100", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest("/streams?limit=150");
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 100 }),
    );
  });

  it("accepts limit of 0", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest("/streams?limit=0");
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 0 }),
    );
  });
});

describe("GET /streams includeTotal", () => {
  it("omits total and skips the count query by default", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest("/streams");
    expect(response.statusCode).toBe(200);
    expect(response.json()).not.toHaveProperty("total");
    expect(streamsRepo.countStreams).not.toHaveBeenCalled();
  });

  it("returns an accurate total when includeTotal=true", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    streamsRepo.countStreams.mockResolvedValue(7);
    const response = await listRequest("/streams?includeTotal=true");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(expect.objectContaining({ total: 7 }));
    expect(response.headers["x-total-count"]).toBe("7");
    expect(streamsRepo.countStreams).toHaveBeenCalledWith(
      expect.objectContaining({ cancelled: undefined, cursor: undefined }),
    );
  });

  it("omits X-Total-Count when includeTotal is false", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest("/streams?includeTotal=false");
    expect(response.statusCode).toBe(200);
    expect(response.headers["x-total-count"]).toBeUndefined();
  });
});

describe("GET /streams cancelled filter", () => {
  it("omits cancelled from filter when parameter is omitted", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest("/streams");
    expect(response.statusCode).toBe(200);
    const call = streamsRepo.listStreams.mock.calls[0][0];
    expect(call.cancelled).toBeUndefined();
  });

  it("filters cancelled streams when cancelled=true", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest("/streams?cancelled=true");
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ cancelled: true }),
    );
  });

  it("filters active streams when cancelled=false", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest("/streams?cancelled=false");
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ cancelled: false }),
    );
  });

  it("applies cancelled=true to the count query when includeTotal=true", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    streamsRepo.countStreams.mockResolvedValue(3);
    const response = await listRequest("/streams?cancelled=true&includeTotal=true");
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.countStreams).toHaveBeenCalledWith(
      expect.objectContaining({ cancelled: true }),
    );
  });

  it("applies cancelled=false to the count query when includeTotal=true", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    streamsRepo.countStreams.mockResolvedValue(5);
    const response = await listRequest("/streams?cancelled=false&includeTotal=true");
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.countStreams).toHaveBeenCalledWith(
      expect.objectContaining({ cancelled: false }),
    );
  });
});

describe("GET /streams cursor pagination", () => {
  it("decodes a valid cursor and passes it to the repository filter", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const cursor = encodeCursor(BigInt(50));
    const response = await listRequest(`/streams?cursor=${encodeURIComponent(cursor)}`);
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: 50n }),
    );
  });

  it("round-trips encodeCursor then decodeCursor unchanged", async () => {
    const encoded = encodeCursor(BigInt(42));
    expect(typeof encoded).toBe("string");
    expect(encoded).not.toContain("streamId");
    // The cursor now also carries optional sort data, so it decodes to an object.
    expect(decodeCursor(encoded)).toEqual({ streamId: 42n });
  });

  it.each([
    ["9223372036854775807", 200],
    ["9223372036854775808", 400],
    ["18446744073709551615", 400],
    ["18446744073709551616", 400],
  ] as const)("validates database range for cursor id %s", async (id, status) => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const response = await listRequest(`/streams?cursor=${encodeCursor(BigInt(id))}`);
    expect(response.statusCode).toBe(status);
    if (status === 400) {
      expect(response.json()).toHaveProperty("error", "invalid cursor");
      expect(streamsRepo.listStreams).not.toHaveBeenCalled();
    } else {
      expect(streamsRepo.listStreams).toHaveBeenCalledWith(
        expect.objectContaining({ cursor: BigInt(id) }),
      );
    }
  });

  it("returns 400 for an invalid cursor string", async () => {
    const response = await listRequest("/streams?cursor=not-a-valid-base64-cursor---");
    expect(response.statusCode).toBe(400);
    expect(response.json()).toHaveProperty("error", "invalid cursor");
    expect(streamsRepo.listStreams).not.toHaveBeenCalled();
  });

  it("returns 400 for a cursor with a missing streamId payload", async () => {
    const bad = Buffer.from(JSON.stringify({ foo: "bar" }), "utf8").toString("base64url");
    const response = await listRequest(`/streams?cursor=${encodeURIComponent(bad)}`);
    expect(response.statusCode).toBe(400);
    expect(streamsRepo.listStreams).not.toHaveBeenCalled();
  });

  it("omits nextCursor when the page is smaller than the limit", async () => {
    streamsRepo.listStreams.mockResolvedValue({
      streams: [makeStream({ streamId: BigInt(3) }), makeStream({ streamId: BigInt(2) })],
    });
    const response = await listRequest("/streams?limit=5");
    expect(response.statusCode).toBe(200);
    expect(response.json()).not.toHaveProperty("nextCursor");
  });

  it("echoes nextCursor when the repository returns one", async () => {
    const cursor = encodeCursor(BigInt(10));
    streamsRepo.listStreams.mockResolvedValue({
      streams: [makeStream({ streamId: BigInt(15) }), makeStream({ streamId: BigInt(12) })],
      nextCursor: cursor,
    });
    const response = await listRequest("/streams?limit=2");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toHaveProperty("nextCursor", cursor);
  });

  it("adds an RFC 8288 next Link while preserving query parameters", async () => {
    const cursor = encodeCursor(BigInt(10));
    streamsRepo.listStreams.mockResolvedValue({
      streams: [makeStream({ streamId: BigInt(15) })],
      nextCursor: cursor,
    });
    const response = await listRequest("/streams?limit=1&sender=GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN&cancelled=false");
    expect(response.statusCode).toBe(200);
    const link = response.headers.link?.toString() ?? "";
    expect(link).toContain('rel="next"');
    expect(link).toContain("cursor=");
    expect(link).toContain("sender=");
    expect(link).toContain("cancelled=false");
  });

  it("reports offset=0 on cursor pages regardless of the offset query parameter", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const cursor = encodeCursor(BigInt(100));
    const response = await listRequest(
      `/streams?cursor=${encodeURIComponent(cursor)}&offset=500`,
    );
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(expect.objectContaining({ offset: 0 }));
  });

  it("cursor mode skips the offset ceiling check (backwards compatible)", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    const cursor = encodeCursor(BigInt(999999));
    const response = await listRequest(
      `/streams?cursor=${encodeURIComponent(cursor)}&offset=50000`,
    );
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalled();
  });

  it("passes cursor alongside other filters and to the count query", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });
    streamsRepo.countStreams.mockResolvedValue(2);
    const cursor = encodeCursor(BigInt(77));
    const response = await listRequest(
      `/streams?cancelled=false&includeTotal=true&cursor=${encodeURIComponent(cursor)}`,
    );
    expect(response.statusCode).toBe(200);
    const expectedFilter = expect.objectContaining({ cancelled: false, cursor: 77n });
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(expectedFilter);
    expect(streamsRepo.countStreams).toHaveBeenCalledWith(expectedFilter);
  });
});

describe("GET /streams/summary", () => {
  it("reports zeroed aggregates when there is no data", async () => {
    streamsRepo.aggregateStreams.mockResolvedValue({
      count: 0,
      totalAmount: "0",
      withdrawn: "0",
    });
    const response = await listRequest("/streams/summary");
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("public, max-age=2");
    expect(response.json()).toEqual({
      pending: { count: 0, totalAmount: "0", withdrawn: "0" },
      streaming: { count: 0, totalAmount: "0", withdrawn: "0" },
      completed: { count: 0, totalAmount: "0", withdrawn: "0" },
      cancelled: { count: 0, totalAmount: "0", withdrawn: "0" },
    });
  });

  it("groups mixed stream states with exact totals", async () => {
    // The route aggregates in pending, streaming, completed, cancelled order.
    streamsRepo.aggregateStreams
      .mockResolvedValueOnce({ count: 1, totalAmount: "100", withdrawn: "0" })
      .mockResolvedValueOnce({ count: 2, totalAmount: "340282366920938463464", withdrawn: "7" })
      .mockResolvedValueOnce({ count: 3, totalAmount: "99999999999999999999999999", withdrawn: "42" })
      .mockResolvedValueOnce({ count: 4, totalAmount: "12345", withdrawn: "12345" });
    const response = await listRequest("/streams/summary");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      pending: { count: 1, totalAmount: "100", withdrawn: "0" },
      streaming: { count: 2, totalAmount: "340282366920938463464", withdrawn: "7" },
      completed: { count: 3, totalAmount: "99999999999999999999999999", withdrawn: "42" },
      cancelled: { count: 4, totalAmount: "12345", withdrawn: "12345" },
    });
  });

  it("serves cached aggregates only until the configured TTL expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    let generation = 0;
    streamsRepo.aggregateStreams.mockImplementation(() =>
      Promise.resolve(
        generation === 0
          ? { count: 1, totalAmount: "100", withdrawn: "0" }
          : { count: 2, totalAmount: "200", withdrawn: "25" },
      ),
    );

    const app = Fastify();
    await app.register(streamRoutes, { summaryCacheTtlMs: 2000 });
    const first = await app.inject({ method: "GET", url: "/streams/summary" });
    vi.advanceTimersByTime(1500);
    const cached = await app.inject({ method: "GET", url: "/streams/summary" });
    generation = 1;
    vi.advanceTimersByTime(500);
    const expired = await app.inject({ method: "GET", url: "/streams/summary" });
    await app.close();

    expect(first.headers["cache-control"]).toBe("public, max-age=2");
    expect(cached.headers["cache-control"]).toBe("public, max-age=0");
    expect(first.json().pending).toEqual({ count: 1, totalAmount: "100", withdrawn: "0" });
    expect(cached.json()).toEqual(first.json());
    expect(expired.json().pending).toEqual({ count: 2, totalAmount: "200", withdrawn: "25" });
    expect(expired.json()).not.toEqual(first.json());
    expect(streamsRepo.aggregateStreams).toHaveBeenCalledTimes(8);
    expect(expired.statusCode).toBe(200);
  });

  it("does not cache when the configured TTL is zero", async () => {
    streamsRepo.aggregateStreams.mockResolvedValue({
      count: 0,
      totalAmount: "0",
      withdrawn: "0",
    });
    const app = Fastify();
    await app.register(streamRoutes, { summaryCacheTtlMs: 0 });
    await app.inject({ method: "GET", url: "/streams/summary" });
    await app.inject({ method: "GET", url: "/streams/summary" });
    await app.close();

    expect(streamsRepo.aggregateStreams).toHaveBeenCalledTimes(8);
  });
});

describe("GET /streams stable ordering (#137)", () => {
  const streamsOrderedByDescId = [
    makeStream({ streamId: 3n }),
    makeStream({ streamId: 2n }),
    makeStream({ streamId: 1n }),
  ];

  it("returns streams in the same order on repeated calls", async () => {
    streamsRepo.listStreams
      .mockResolvedValueOnce({ streams: streamsOrderedByDescId })
      .mockResolvedValueOnce({ streams: streamsOrderedByDescId })
      .mockResolvedValueOnce({ streams: streamsOrderedByDescId });

    const response1 = await listRequest("/streams");
    const response2 = await listRequest("/streams");
    const response3 = await listRequest("/streams");

    expect(response1.json().streams.map((s: { id: string }) => s.id)).toEqual(["3", "2", "1"]);
    expect(response2.json().streams.map((s: { id: string }) => s.id)).toEqual(["3", "2", "1"]);
    expect(response3.json().streams.map((s: { id: string }) => s.id)).toEqual(["3", "2", "1"]);
  });

  it("matches the documented default order (streamId descending)", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: streamsOrderedByDescId });

    const response = await listRequest("/streams");
    const ids = response.json().streams.map((s: { id: string }) => s.id);

    expect(ids).toEqual(["3", "2", "1"]);
  });

  it("preserves deterministic order with a single stream", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [makeStream({ streamId: 42n })] });

    const response = await listRequest("/streams");
    expect(response.json().streams.map((s: { id: string }) => s.id)).toEqual(["42"]);
  });
});

describe("GET /streams recipient filter (#136)", () => {
  const RECIPIENT = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
  const OTHER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

  it("returns only streams addressed to the specified recipient", async () => {
    const recipientStreams = [
      makeStream({ streamId: 1n, recipient: RECIPIENT }),
      makeStream({ streamId: 2n, recipient: RECIPIENT }),
    ];
    streamsRepo.listStreams.mockResolvedValue({ streams: recipientStreams });

    const response = await listRequest(`/streams?recipient=${RECIPIENT}`);
    expect(response.statusCode).toBe(200);
    expect(response.json().streams).toHaveLength(2);
    expect(response.json().streams.every((s: { recipient: string }) => s.recipient === RECIPIENT)).toBe(true);
  });

  it("excludes streams addressed to a different recipient", async () => {
    const allStreams = [
      makeStream({ streamId: 1n, recipient: RECIPIENT }),
      makeStream({ streamId: 2n, recipient: OTHER }),
    ];
    streamsRepo.listStreams.mockResolvedValue({ streams: [allStreams[0]] });

    const response = await listRequest(`/streams?recipient=${RECIPIENT}`);
    expect(response.statusCode).toBe(200);
    expect(response.json().streams).toHaveLength(1);
    expect(response.json().streams[0].recipient).toBe(RECIPIENT);
  });

  it("passes the recipient filter to the repository", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });

    await listRequest(`/streams?recipient=${RECIPIENT}`);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ recipient: RECIPIENT }),
    );
  });

  it("returns an empty list when no streams match the recipient", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });

    const response = await listRequest(`/streams?recipient=${OTHER}`);
    expect(response.statusCode).toBe(200);
    expect(response.json().streams).toEqual([]);
  });

  it("normalizes recipient address (lowercase, trimmed)", async () => {
    streamsRepo.listStreams.mockResolvedValue({ streams: [] });

    const padded = `  ${RECIPIENT.toLowerCase()} `;
    const response = await listRequest(`/streams?recipient=${encodeURIComponent(padded)}`);
    expect(response.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenCalledWith(
      expect.objectContaining({ recipient: RECIPIENT }),
    );
  });
});
