import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const streamsRepo = vi.hoisted(() => ({
  getStream: vi.fn(),
  listStreams: vi.fn(),
  countStreams: vi.fn(),
  aggregateStreams: vi.fn(),
}));

const indexedEventsRepo = vi.hoisted(() => ({
  listIndexedEvents: vi.fn(),
  listIndexedEventsWithCumulative: vi.fn(),
}));

vi.mock("../../src/repositories/streams.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/repositories/streams.js")>();
  return { ...actual, ...streamsRepo };
});

vi.mock("../../src/repositories/indexed-events.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/repositories/indexed-events.js")>();
  return { ...actual, ...indexedEventsRepo };
});

const { streamRoutes } = await import("../../src/routes/streams.js");
const { streamEventSchema } = await import("../../src/schema.js");

describe("GET /streams?reference= (#822)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    streamsRepo.listStreams.mockResolvedValue({ streams: [], nextCursor: undefined });
  });

  it("parses UTF-8 and 0x-hex reference filters to exact bytes", async () => {
    const app = Fastify();
    await app.register(streamRoutes);

    const utf8Res = await app.inject({ method: "GET", url: "/streams?reference=inv-42" });
    expect(utf8Res.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ reference: Buffer.from("inv-42", "utf8") }),
    );

    const hexRes = await app.inject({ method: "GET", url: "/streams?reference=0x696e762d3432" });
    expect(hexRes.statusCode).toBe(200);
    expect(streamsRepo.listStreams).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ reference: Buffer.from("inv-42", "utf8") }),
    );

    await app.close();
  });

  it("rejects empty, malformed hex, or >64 byte references", async () => {
    const app = Fastify();
    await app.register(streamRoutes);

    for (const bad of ["", "0xzz", "0xabc", "a".repeat(65)]) {
      const res = await app.inject({
        method: "GET",
        url: `/streams?reference=${encodeURIComponent(bad)}`,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toHaveProperty("code", "VALIDATION_ERROR");
    }

    await app.close();
  });
});

describe("GET /streams/:id/events topped_up & recipient_transferred (#823)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("includes topped_up and recipient_transferred in schema and route response", async () => {
    expect(streamEventSchema.properties.kind.enum).toContain("topped_up");
    expect(streamEventSchema.properties.kind.enum).toContain("recipient_transferred");

    streamsRepo.getStream.mockResolvedValue({ streamId: 42n });
    indexedEventsRepo.listIndexedEvents.mockResolvedValue([
      {
        eventId: "0001-0001",
        kind: "topped_up",
        streamId: "42",
        ledger: 100,
        txHash: "0x1",
        sender: "GA1",
        recipient: null,
        token: null,
        totalAmount: { toString: () => "1500" },
        amount: { toString: () => "500" },
        recipientAmount: null,
        senderRefund: null,
        startTime: null,
        endTime: 1700007200n,
        cliffTime: null,
        closedAt: 1700000500n,
      },
      {
        eventId: "0002-0001",
        kind: "recipient_transferred",
        streamId: "42",
        ledger: 101,
        txHash: "0x2",
        sender: null,
        recipient: "GB2NEW",
        token: null,
        totalAmount: null,
        amount: null,
        recipientAmount: null,
        senderRefund: null,
        startTime: null,
        endTime: null,
        cliffTime: null,
        closedAt: 1700000600n,
      },
    ]);

    const app = Fastify();
    await app.register(streamRoutes);

    const res = await app.inject({ method: "GET", url: "/streams/42/events" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      expect.objectContaining({
        kind: "topped_up",
        sender: "GA1",
        amount: "500",
        totalAmount: "1500",
        endTime: "1700007200",
      }),
      expect.objectContaining({
        kind: "recipient_transferred",
        recipient: "GB2NEW",
      }),
    ]);

    const filteredRes = await app.inject({
      method: "GET",
      url: "/streams/42/events?kind=recipient_transferred",
    });
    expect(filteredRes.statusCode).toBe(200);
    expect(indexedEventsRepo.listIndexedEvents).toHaveBeenLastCalledWith(
      42n,
      "recipient_transferred",
    );

    await app.close();
  });
});
