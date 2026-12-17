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

function makeStream(overrides: Record<string, unknown> = {}) {
  return {
    streamId: 42n,
    sender: "GA1sender",
    recipient: "GB2recipient",
    token: "CA3token",
    totalAmount: { toString: () => "1000" },
    withdrawn: { toString: () => "0" },
    startTime: 1700000000n,
    endTime: 1700003600n,
    cliffTime: 1700000000n,
    cancelled: false,
    createdLedger: 100,
    updatedLedger: 200,
    lastEventId: null,
    chainCreatedAt: 1700000055n,
    reference: Buffer.from("inv-42"),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe("stream view chainCreatedAt/reference & event history destination (#820, #821)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("returns chainCreatedAt and hex-encoded reference on GET /streams/:id", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());

    const app = Fastify();
    await app.register(streamRoutes);
    const res = await app.inject({ method: "GET", url: "/streams/42" });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id: "42",
      chainCreatedAt: "1700000055",
      reference: Buffer.from("inv-42").toString("hex"),
    });
  });

  it("returns null for chainCreatedAt and reference on legacy rows", async () => {
    streamsRepo.getStream.mockResolvedValue(
      makeStream({ chainCreatedAt: null, reference: null }),
    );

    const app = Fastify();
    await app.register(streamRoutes);
    const res = await app.inject({ method: "GET", url: "/streams/42" });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id: "42",
      chainCreatedAt: null,
      reference: null,
    });
  });

  it("returns destination in GET /streams/:id/events", async () => {
    streamsRepo.getStream.mockResolvedValue(makeStream());
    indexedEventsRepo.listIndexedEvents.mockResolvedValue([
      {
        eventId: "0001-0001",
        kind: "withdrawn",
        streamId: "42",
        ledger: 200,
        txHash: "0xabc",
        sender: null,
        recipient: "GB2recipient",
        destination: "GD3payout",
        token: null,
        totalAmount: null,
        amount: { toString: () => "250" },
        recipientAmount: null,
        senderRefund: null,
        startTime: null,
        endTime: null,
        cliffTime: null,
        closedAt: 1700001000n,
      },
    ]);

    const app = Fastify();
    await app.register(streamRoutes);
    const res = await app.inject({ method: "GET", url: "/streams/42/events" });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      expect.objectContaining({
        eventId: "0001-0001",
        kind: "withdrawn",
        recipient: "GB2recipient",
        destination: "GD3payout",
      }),
    ]);
  });
});
