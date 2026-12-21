import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { registerErrorHandlers } from "../../src/error-handlers.js";

const streamsRepo = vi.hoisted(() => ({
  getStream: vi.fn(),
}));

const indexedEventsRepo = vi.hoisted(() => ({
  listIndexedEvents: vi.fn(),
  listIndexedEventsWithCumulative: vi.fn(),
}));

vi.mock("../../src/repositories/streams.js", () => streamsRepo);
vi.mock("../../src/repositories/indexed-events.js", () => indexedEventsRepo);

const { streamRoutes } = await import("../../src/routes/streams.js");

beforeEach(() => {
  vi.resetAllMocks();
});

function makeStream() {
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
  };
}

async function getHistory(id: string, query: string = "") {
  const app = Fastify();
  // Mirror production wiring before the routes are registered: without the
  // app's error handlers, Fastify serializes a schema-validation failure
  // against the route's 400 response schema, which then fails because the raw
  // error has no `requestId`.
  registerErrorHandlers(app);
  await app.register(streamRoutes);
  const response = await app.inject({ method: "GET", url: `/streams/${id}/events${query}` });
  await app.close();
  return response;
}

describe("GET /streams/:id/events", () => {
  it("returns an empty array for a valid stream without events", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());
    indexedEventsRepo.listIndexedEvents.mockResolvedValue([]);

    const response = await getHistory("42");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
  });

  it("returns events in eventId order and preserves decimal precision", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());
    indexedEventsRepo.listIndexedEvents.mockResolvedValue([
      {
        eventId: "0000000000000000000001",
        kind: "created",
        streamId: "42",
        ledger: 100,
        txHash: "0xabc",
        sender: "GA1sender",
        recipient: "GB2recipient",
        token: "CA3token",
        totalAmount: { toString: () => "18446744073709551615" },
        amount: null,
        recipientAmount: null,
        senderRefund: null,
        startTime: 1n,
        endTime: 2n,
        cliffTime: 1n,
        closedAt: 100n,
      },
      {
        eventId: "0000000000000000000002",
        kind: "withdrawn",
        streamId: "42",
        ledger: 101,
        txHash: "0xdef",
        sender: null,
        recipient: "GB2recipient",
        token: null,
        totalAmount: null,
        amount: { toString: () => "1234567890123456789" },
        recipientAmount: null,
        senderRefund: null,
        startTime: null,
        endTime: null,
        cliffTime: null,
        closedAt: 101n,
      },
    ]);

    const response = await getHistory("42");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([
      expect.objectContaining({
        eventId: "0000000000000000000001",
        kind: "created",
        totalAmount: "18446744073709551615",
      }),
      expect.objectContaining({
        eventId: "0000000000000000000002",
        kind: "withdrawn",
        amount: "1234567890123456789",
      }),
    ]);
  });

  it("returns 404 for an unknown stream", async () => {
    streamsRepo.getStream.mockResolvedValue(null);

    const response = await getHistory("999");
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      code: "NOT_FOUND",
      error: "stream not found",
    });
  });

  it("filters events by kind when kind query parameter is provided", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());
    indexedEventsRepo.listIndexedEvents.mockResolvedValue([
      {
        eventId: "0000000000000000000002",
        kind: "withdrawn",
        streamId: "42",
        ledger: 101,
        txHash: "0xdef",
        sender: null,
        recipient: "GB2recipient",
        token: null,
        totalAmount: null,
        amount: { toString: () => "500" },
        recipientAmount: null,
        senderRefund: null,
        startTime: null,
        endTime: null,
        cliffTime: null,
        closedAt: 101n,
      },
    ]);

    const response = await getHistory("42", "?kind=withdrawn");
    expect(response.statusCode).toBe(200);
    expect(indexedEventsRepo.listIndexedEvents).toHaveBeenCalledWith(42n, "withdrawn", { limit: 51 });
    expect(response.json()).toEqual([
      expect.objectContaining({
        eventId: "0000000000000000000002",
        kind: "withdrawn",
        amount: "500",
      }),
    ]);
  });

  it("passes created kind to repository when kind=created", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());
    indexedEventsRepo.listIndexedEvents.mockResolvedValue([]);

    const response = await getHistory("42", "?kind=created");
    expect(response.statusCode).toBe(200);
    expect(indexedEventsRepo.listIndexedEvents).toHaveBeenCalledWith(42n, "created", { limit: 51 });
  });

  it("passes cancelled kind to repository when kind=cancelled", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());
    indexedEventsRepo.listIndexedEvents.mockResolvedValue([]);

    const response = await getHistory("42", "?kind=cancelled");
    expect(response.statusCode).toBe(200);
    expect(indexedEventsRepo.listIndexedEvents).toHaveBeenCalledWith(42n, "cancelled", { limit: 51 });
  });

  it("passes undefined kind to repository when kind query parameter is omitted", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());
    indexedEventsRepo.listIndexedEvents.mockResolvedValue([]);

    const response = await getHistory("42");
    expect(response.statusCode).toBe(200);
    expect(indexedEventsRepo.listIndexedEvents).toHaveBeenCalledWith(42n, undefined, { limit: 51 });
  });

  it("passes an inclusive ledger range to the repository", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());
    indexedEventsRepo.listIndexedEvents.mockResolvedValue([]);

    const response = await getHistory("42", "?fromLedger=100&toLedger=200");
    expect(response.statusCode).toBe(200);
    expect(indexedEventsRepo.listIndexedEvents).toHaveBeenCalledWith(42n, undefined, { limit: 51 }, { fromLedger: 100, toLedger: 200 });
  });

  it("accepts either ledger bound on its own", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());
    indexedEventsRepo.listIndexedEvents.mockResolvedValue([]);

    expect((await getHistory("42", "?fromLedger=150")).statusCode).toBe(200);
    expect(indexedEventsRepo.listIndexedEvents).toHaveBeenLastCalledWith(42n, undefined, { limit: 51 }, { fromLedger: 150 });
    expect((await getHistory("42", "?toLedger=150")).statusCode).toBe(200);
    expect(indexedEventsRepo.listIndexedEvents).toHaveBeenLastCalledWith(42n, undefined, { limit: 51 }, { toLedger: 150 });
  });

  it("combines the ledger range with kind, cumulative and the cursor", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());
    indexedEventsRepo.listIndexedEventsWithCumulative.mockResolvedValue([]);

    const response = await getHistory("42", "?kind=withdrawn&cumulative=true&fromLedger=100&toLedger=100&cursor=0000000000000000000001&limit=10");
    expect(response.statusCode).toBe(200);
    expect(indexedEventsRepo.listIndexedEventsWithCumulative).toHaveBeenCalledWith(
      42n,
      "withdrawn",
      { limit: 11, after: "0000000000000000000001" },
      { fromLedger: 100, toLedger: 100 },
    );
    expect(indexedEventsRepo.listIndexedEvents).not.toHaveBeenCalled();
  });

  it.each([
    ["?fromLedger=200&toLedger=100", "fromLedger must not be greater than toLedger"],
    ["?fromLedger=-1", undefined],
    ["?toLedger=abc", undefined],
    ["?fromLedger=1.5", undefined],
    ["?toLedger=4294967296", undefined],
  ])("returns 400 for an invalid ledger range %s", async (query, message) => {
    streamsRepo.getStream.mockResolvedValue(makeStream());

    const response = await getHistory("42", query);
    expect(response.statusCode).toBe(400);
    if (message) expect(response.json()).toMatchObject({ code: "VALIDATION_ERROR", error: message });
    expect(indexedEventsRepo.listIndexedEvents).not.toHaveBeenCalled();
  });

  it("returns 400 for an unknown kind", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());

    const response = await getHistory("42", "?kind=unknown");
    expect(response.statusCode).toBe(400);
    expect(indexedEventsRepo.listIndexedEvents).not.toHaveBeenCalled();
  });
});
