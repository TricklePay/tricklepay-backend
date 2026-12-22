// Tests for GET /accounts/:address/events

import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const indexedEventsRepo = vi.hoisted(() => ({
  listIndexedEventsByAccount: vi.fn(),
}));

vi.mock("../../src/repositories/indexed-events.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/repositories/indexed-events.js")>();
  return { ...actual, ...indexedEventsRepo };
});

const { streamRoutes } = await import("../../src/routes/streams.js");

const ADDRESS = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

function makeEvent(overrides: Record<string, unknown> = {}) {
  return {
    eventId: "0241763773516349440-0000000001",
    kind: "created",
    streamId: "42",
    ledger: 1000,
    txHash: "abc123",
    sender: ADDRESS,
    recipient: "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
    destination: null,
    token: "CTOKEN",
    totalAmount: null,
    amount: null,
    recipientAmount: null,
    senderRefund: null,
    startTime: null,
    endTime: null,
    cliffTime: null,
    closedAt: null,
    ...overrides,
  };
}

async function request(url: string) {
  const app = Fastify();
  await app.register(streamRoutes);
  const response = await app.inject({ method: "GET", url });
  await app.close();
  return response;
}

beforeEach(() => {
  vi.resetAllMocks();
  indexedEventsRepo.listIndexedEventsByAccount.mockResolvedValue([]);
});

describe("GET /accounts/:address/events", () => {
  it("returns 400 for an invalid address", async () => {
    const res = await request("/accounts/not-a-valid-address/events");
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION_ERROR");
  });

  it("returns 400 for an invalid kind", async () => {
    const res = await request(`/accounts/${ADDRESS}/events?kind=bogus`);
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION_ERROR");
  });

  it("returns 400 for a limit below 1", async () => {
    const res = await request(`/accounts/${ADDRESS}/events?limit=0`);
    expect(res.statusCode).toBe(400);
  });

  it("returns 400 for a limit above 100", async () => {
    const res = await request(`/accounts/${ADDRESS}/events?limit=101`);
    expect(res.statusCode).toBe(400);
  });

  it("returns an empty feed when no events exist", async () => {
    const res = await request(`/accounts/${ADDRESS}/events`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ events: [] });
  });

  it("returns events mapped to the StreamEvent shape", async () => {
    indexedEventsRepo.listIndexedEventsByAccount.mockResolvedValue([makeEvent()]);
    const res = await request(`/accounts/${ADDRESS}/events`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.events).toHaveLength(1);
    expect(body.events[0]).toMatchObject({
      eventId: "0241763773516349440-0000000001",
      kind: "created",
      streamId: "42",
      ledger: 1000,
      txHash: "abc123",
    });
    expect(body.nextCursor).toBeUndefined();
  });

  it("sets nextCursor when more events are available", async () => {
    // listIndexedEventsByAccount returns limit+1 rows when there is a next page.
    const events = Array.from({ length: 51 }, (_, i) =>
      makeEvent({ eventId: `event-${String(i).padStart(3, "0")}` }),
    );
    indexedEventsRepo.listIndexedEventsByAccount.mockResolvedValue(events);

    const res = await request(`/accounts/${ADDRESS}/events`); // default limit=50
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.events).toHaveLength(50);
    expect(body.nextCursor).toBe("event-049");
  });

  it("passes kind filter through to the repository", async () => {
    const res = await request(`/accounts/${ADDRESS}/events?kind=withdrawn`);
    expect(res.statusCode).toBe(200);
    expect(indexedEventsRepo.listIndexedEventsByAccount).toHaveBeenCalledWith(
      ADDRESS,
      expect.objectContaining({ kind: "withdrawn" }),
    );
  });

  it("passes cursor through to the repository", async () => {
    const res = await request(`/accounts/${ADDRESS}/events?cursor=some-cursor-id`);
    expect(res.statusCode).toBe(200);
    expect(indexedEventsRepo.listIndexedEventsByAccount).toHaveBeenCalledWith(
      ADDRESS,
      expect.objectContaining({ cursor: "some-cursor-id" }),
    );
  });

  it("passes limit through to the repository", async () => {
    const res = await request(`/accounts/${ADDRESS}/events?limit=10`);
    expect(res.statusCode).toBe(200);
    expect(indexedEventsRepo.listIndexedEventsByAccount).toHaveBeenCalledWith(
      ADDRESS,
      expect.objectContaining({ limit: 10 }),
    );
  });

  it("sets Cache-Control: public, max-age=30", async () => {
    const res = await request(`/accounts/${ADDRESS}/events`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=30");
  });
});
