import { Prisma, type Stream } from "@prisma/client";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_QUERY_TIMEOUT_MS, QueryTimeoutError, prisma } from "../../src/db.js";

import {
  clearFailedEvent,
  failedEventFromDecoded,
  recordFailedEvent,
} from "../../src/repositories/failed-events.js";
import {
  applyWithdrawal,
  countStreams,
  getStream,
  listStreams,
  listTokens,
  decodeTokenCursor,
  encodeTokenCursor,
  getAccountSummary,
  orderByFromFilter,
  statusWhere,
  upsertStream,
  type StreamFilter,
  type UpsertStreamInput,
} from "../../src/repositories/streams.js";

type StreamRow = Stream & {
  totalAmount: Prisma.Decimal;
  withdrawn: Prisma.Decimal;
};

function partialStream(overrides: Partial<StreamRow> = {}): StreamRow {
  return {
    streamId: 1n,
    sender: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    recipient: "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
    token: "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7",
    totalAmount: new Prisma.Decimal(0),
    withdrawn: new Prisma.Decimal(0),
    startTime: 0n,
    endTime: 0n,
    cliffTime: 0n,
    cancelled: false,
    createdLedger: 0,
    updatedLedger: 0,
    lastEventId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as StreamRow;
}

it("labels the unfiltered token aggregate as total streamed", async () => {
  // An unfiltered sum includes active, completed, and cancelled streams.
  const groupBy = vi.spyOn(prisma.stream, "groupBy").mockResolvedValueOnce([
    {
      token: "TOKEN",
      _count: { streamId: 3 },
      _sum: { totalAmount: new Prisma.Decimal(600) },
    },
  ] as never);

  const tokens = await listTokens();
  expect(groupBy.mock.calls[0]?.[0]).not.toHaveProperty("where");
  expect(tokens[0]).toMatchObject({ count: 3, totalStreamed: "600" });
  groupBy.mockRestore();
});

it("pages tokens by address after the cursor token", async () => {
  const groupBy = vi.spyOn(prisma.stream, "groupBy").mockResolvedValueOnce([] as never);

  await listTokens({}, { limit: 11, after: "CA2" });
  expect(groupBy.mock.calls[0]?.[0]).toMatchObject({
    where: { token: { gt: "CA2" } },
    orderBy: { token: "asc" },
    take: 11,
  });
  groupBy.mockRestore();
});

it("round-trips the token cursor and rejects malformed ones", () => {
  expect(decodeTokenCursor(encodeTokenCursor("CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7"))).toBe(
    "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7",
  );
  for (const bad of ["", "%%%", Buffer.from("{}").toString("base64url"), Buffer.from('{"token":""}').toString("base64url")]) {
    expect(decodeTokenCursor(bad)).toBeNull();
  }
});

it("filters the token aggregate by sender", async () => {
  const sender = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
  const groupBy = vi.spyOn(prisma.stream, "groupBy").mockResolvedValueOnce([] as never);

  await listTokens({ sender });

  expect(groupBy.mock.calls[0]?.[0]).toHaveProperty("where", { sender });
  groupBy.mockRestore();
});

it("filters the token aggregate by recipient", async () => {
  const recipient = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
  const groupBy = vi.spyOn(prisma.stream, "groupBy").mockResolvedValueOnce([] as never);

  await listTokens({ recipient });

  expect(groupBy.mock.calls[0]?.[0]).toHaveProperty("where", { recipient });
  groupBy.mockRestore();
});

it("returns a bounded aggregate for an account with many streams", async () => {
  const query = vi.spyOn(prisma, "$queryRaw").mockResolvedValueOnce([
    {
      direction: "incoming",
      token: "TOKEN",
      count: 50000n,
      totalAmount: new Prisma.Decimal(100000),
      withdrawn: new Prisma.Decimal(20000),
      vested: new Prisma.Decimal(50000),
      withdrawable: new Prisma.Decimal(30000),
    },
  ] as never);

  const summary = await getAccountSummary("ACCOUNT", 1500n);
  expect(query).toHaveBeenCalledTimes(1);
  expect(summary.incoming).toMatchObject({
    count: 50000,
    byToken: { TOKEN: { vested: "50000", withdrawable: "30000" } },
  });
  expect(summary.outgoing.count).toBe(0);
  query.mockRestore();
});

it("keeps account amounts separate for two tokens", async () => {
  const amount = (value: number) => new Prisma.Decimal(value);
  const query = vi.spyOn(prisma, "$queryRaw").mockResolvedValueOnce([
    { direction: "incoming", token: "XLM", count: 2n, totalAmount: amount(1000), withdrawn: amount(100), vested: amount(500), withdrawable: amount(400) },
    { direction: "incoming", token: "USDC", count: 1n, totalAmount: amount(2000), withdrawn: amount(200), vested: amount(1000), withdrawable: amount(800) },
  ] as never);

  const summary = await getAccountSummary("ACCOUNT", 1500n);
  expect(summary.incoming.count).toBe(3);
  expect(summary.incoming.byToken.XLM.totalAmount).toBe("1000");
  expect(summary.incoming.byToken.USDC.totalAmount).toBe("2000");
  expect(summary.incoming).not.toHaveProperty("totalAmount");
  query.mockRestore();
});

it("returns near-maximum account amounts as plain decimal strings", async () => {
  const query = vi.spyOn(prisma, "$queryRaw").mockResolvedValueOnce([
    {
      direction: "incoming",
      token: "TOKEN_A",
      count: 3n,
      totalAmount: new Prisma.Decimal("680564733841876926926749214863536422452"),
      withdrawn: new Prisma.Decimal("85070591730234615865843651857942052863"),
      vested: new Prisma.Decimal("170141183460469231731687303715884105726"),
      withdrawable: new Prisma.Decimal("85070591730234615865843651857942052863"),
    },
    {
      direction: "outgoing",
      token: "TOKEN_B",
      count: 2n,
      totalAmount: new Prisma.Decimal("680564733841876926926749214863536411448"),
      withdrawn: new Prisma.Decimal("170141183460469231731687303715884100000"),
      vested: new Prisma.Decimal("340282366920938463463374607431768200000"),
      withdrawable: new Prisma.Decimal("170141183460469231731687303715884100000"),
    },
  ] as never);

  const summary = await getAccountSummary("ACCOUNT", 5000n);
  expect(summary.incoming.count).toBe(3);
  expect(summary.incoming.byToken.TOKEN_A).toEqual({
    totalAmount: "680564733841876926926749214863536422452",
    total: "680564733841876926926749214863536422452",
    withdrawn: "85070591730234615865843651857942052863",
    vested: "170141183460469231731687303715884105726",
    withdrawable: "85070591730234615865843651857942052863",
  });
  expect(summary.outgoing.count).toBe(2);
  expect(summary.outgoing.byToken.TOKEN_B).toEqual({
    totalAmount: "680564733841876926926749214863536411448",
    total: "680564733841876926926749214863536411448",
    withdrawn: "170141183460469231731687303715884100000",
    vested: "340282366920938463463374607431768200000",
    withdrawable: "170141183460469231731687303715884100000",
  });
  query.mockRestore();
});

describe("failed events repository", () => {
  it("records the originating error message and event identity", async () => {
    const upsert = vi.spyOn(prisma.failedEvent, "upsert").mockResolvedValueOnce({} as never);
    const event = {
      id: "0000000000000000002",
      kind: "withdrawn",
      streamId: 99n,
      ledger: 321,
      txHash: "0xabc",
    } as any;

    await recordFailedEvent(
      failedEventFromDecoded(event, new Error("insufficient balance")),
    );

    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { eventId: event.id },
        create: expect.objectContaining({
          eventId: event.id,
          txHash: "0xabc",
          error: "insufficient balance",
        }),
        update: expect.objectContaining({ txHash: "0xabc" }),
      }),
    );
  });

  it("records the diagnostic details needed for an operator to find a failed event", async () => {
    const upsert = vi.spyOn(prisma.failedEvent, "upsert").mockResolvedValueOnce({} as never);

    await recordFailedEvent({
      eventId: "0000000000000000001",
      kind: "created",
      streamId: "7",
      ledger: 123,
      error: "stream missing",
    });

    expect(upsert).toHaveBeenCalledWith({
      where: { eventId: "0000000000000000001" },
      create: {
        eventId: "0000000000000000001",
        kind: "created",
        streamId: "7",
        ledger: 123,
        txHash: null,
        error: "stream missing",
        failureCount: 1,
      },
      update: {
        txHash: undefined,
        error: "stream missing",
        failureCount: { increment: 1 },
      },
    });
  });

  it("clears the failed-event record after a successful apply", async () => {
    const deleteMany = vi.spyOn(prisma.failedEvent, "deleteMany").mockResolvedValueOnce({ count: 1 });

    await clearFailedEvent({ eventId: "0000000000000000001" });

    expect(deleteMany).toHaveBeenCalledWith({ where: { eventId: "0000000000000000001" } });
  });

  it("builds a failed-event summary from a decoded event and error", () => {
    const event = {
      id: "0000000000000000002",
      kind: "withdrawn",
      streamId: 99n,
      ledger: 321,
      closedAt: 123n,
      txHash: "0xabc",
      recipient: "Grecipient",
      amount: 50n,
    } as any;

    expect(failedEventFromDecoded(event, new Error("insufficient balance"))).toEqual({
      eventId: "0000000000000000002",
      kind: "withdrawn",
      streamId: "99",
      ledger: 321,
      txHash: "0xabc",
      error: "insufficient balance",
    });
  });
});

describe("failed events retention boundary", () => {
  function isEligibleForRemoval(recordedAt: Date, now: Date, retentionDays = 30): boolean {
    const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
    return recordedAt.getTime() < cutoff.getTime();
  }

  it("treats records older than the retention window as eligible for removal", () => {
    const now = new Date("2024-05-31T00:00:00.000Z");
    const recordedAt = new Date("2024-04-30T23:59:59.999Z");

    expect(isEligibleForRemoval(recordedAt, now)).toBe(true);
  });

  it("retains records newer than the retention window", () => {
    const now = new Date("2024-05-31T00:00:00.000Z");
    const recordedAt = new Date("2024-05-01T00:00:00.000Z");

    expect(isEligibleForRemoval(recordedAt, now)).toBe(false);
  });
});

describe("streams repository token filter", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("listStreams with no filter does not constrain token in where clause", async () => {
    const rows = [partialStream()];
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce(rows);
    const filter: StreamFilter = {};
    const result = await listStreams(filter);
    expect(result.streams).toBe(rows);
    expect(spy).toHaveBeenCalledOnce();
    const args = spy.mock.calls[0][0]!;
    expect((args.where as Record<string, unknown> | undefined)?.token).toBeUndefined();
  });

  it("listStreams with token filter passes exact token to where clause", async () => {
    const token = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";
    const rows = [partialStream({ token })];
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce(rows);
    const result = await listStreams({ token });
    expect(result.streams).toBe(rows);
    const where = spy.mock.calls[0][0]!.where as Record<string, unknown>;
    expect(where.token).toBe(token);
  });

  it("listStreams returns empty streams array when no streams match token", async () => {
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);
    const result = await listStreams({
      token: "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7",
    });
    expect(result).toEqual({ streams: [] });
    expect(spy).toHaveBeenCalledOnce();
  });

  it("listStreams combines token with sender and cancelled filters", async () => {
    const token = "CTOKENAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const sender = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);
    await listStreams({ token, sender, cancelled: false });
    const where = spy.mock.calls[0][0]!.where as Record<string, unknown>;
    expect(where.token).toBe(token);
    expect(where.sender).toBe(sender);
    expect(where.cancelled).toBe(false);
  });

  it("listStreams combines token with recipient filter", async () => {
    const token = "CTOKENAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const recipient = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);
    await listStreams({ token, recipient });
    const where = spy.mock.calls[0][0]!.where as Record<string, unknown>;
    expect(where.token).toBe(token);
    expect(where.recipient).toBe(recipient);
  });

  it("listStreams preserves limit and offset alongside token filter", async () => {
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);
    const token = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";
    await listStreams({ token, limit: 10, offset: 30 });
    const args = spy.mock.calls[0][0]!;
    expect((args.where as Record<string, unknown>).token).toBe(token);
    expect(args.take).toBe(11);
    expect(args.skip).toBe(30);
  });

  it("countStreams with no filter does not constrain token", async () => {
    const spy = vi.spyOn(prisma.stream, "count").mockResolvedValueOnce(7);
    const filter: StreamFilter = {};
    const result = await countStreams(filter);
    expect(result).toBe(7);
    const args = spy.mock.calls[0][0]!;
    expect((args.where as Record<string, unknown> | undefined)?.token).toBeUndefined();
  });

  it("countStreams applies token filter to the count where clause", async () => {
    const token = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";
    const spy = vi.spyOn(prisma.stream, "count").mockResolvedValueOnce(3);
    const result = await countStreams({ token });
    expect(result).toBe(3);
    const where = spy.mock.calls[0][0]!.where as Record<string, unknown>;
    expect(where.token).toBe(token);
  });

  it("countStreams returns zero for a token with no streams", async () => {
    const spy = vi.spyOn(prisma.stream, "count").mockResolvedValueOnce(0);
    const result = await countStreams({
      token: "CNOMATCHAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    });
    expect(result).toBe(0);
    expect(spy).toHaveBeenCalledOnce();
  });

  it("countStreams combines token with sender and cancelled filters", async () => {
    const token = "CTOKENAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const sender = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const spy = vi.spyOn(prisma.stream, "count").mockResolvedValueOnce(0);
    await countStreams({ token, sender, cancelled: true });
    const where = spy.mock.calls[0][0]!.where as Record<string, unknown>;
    expect(where.token).toBe(token);
    expect(where.sender).toBe(sender);
    expect(where.cancelled).toBe(true);
  });

  it("listStreams omits token from where when filter fields are provided but not token", async () => {
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);
    await listStreams({
      sender: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
      cancelled: true,
    });
    const where = spy.mock.calls[0][0]!.where as Record<string, unknown>;
    expect(where).not.toHaveProperty("token");
    expect(where.sender).toBeDefined();
    expect(where.cancelled).toBe(true);
  });
});

describe("streams repository upsert idempotency (#141)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("applying the same stream twice leaves one row", async () => {
    const input: UpsertStreamInput = {
      streamId: 42n,
      sender: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
      recipient: "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
      token: "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7",
      totalAmount: 1000n,
      withdrawn: 0n,
      startTime: 1700000000n,
      endTime: 1700003600n,
      cliffTime: 1700000000n,
      cancelled: false,
      ledger: 100,
      eventId: "0000000000000000001",
    };

    const upsert = vi.spyOn(prisma.stream, "upsert").mockResolvedValue({} as never);

    await upsertStream(input);
    await upsertStream(input);

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { streamId: 42n },
      }),
    );
  });

  it("second write does not corrupt stored values", async () => {
    const input: UpsertStreamInput = {
      streamId: 99n,
      sender: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
      recipient: "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
      token: "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7",
      totalAmount: 5000n,
      withdrawn: 0n,
      startTime: 1700000000n,
      endTime: 1700003600n,
      cliffTime: 1700000000n,
      cancelled: false,
      ledger: 100,
      eventId: "0000000000000000001",
    };

    const upsert = vi.spyOn(prisma.stream, "upsert").mockResolvedValue({} as never);

    await upsertStream(input);

    const secondInput = { ...input, eventId: "0000000000000000002", ledger: 101 };
    await upsertStream(secondInput);

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          totalAmount: expect.any(Prisma.Decimal),
          updatedLedger: 101,
        }),
      }),
    );
  });
});

describe("streams repository bounded reads (#221)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("resolves a read that finishes inside the bound", async () => {
    vi.spyOn(prisma.stream, "findUnique").mockResolvedValueOnce(null);

    await expect(getStream({ streamId: 1n })).resolves.toBeNull();
  });

  it("rejects a read that exceeds its bound instead of hanging", async () => {
    vi.useFakeTimers();
    vi.spyOn(prisma.stream, "findUnique").mockImplementation(
      () => new Promise(() => {}) as never,
    );

    const pending = getStream({ streamId: 1n });
    const assertion = expect(pending).rejects.toBeInstanceOf(QueryTimeoutError);

    // The query never settles; only the bound can end the wait.
    vi.advanceTimersByTime(DEFAULT_QUERY_TIMEOUT_MS + 1);

    await assertion;
  });
});

describe("streams repository ordering", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("applies default ordering by streamId desc when no specific filter is provided", async () => {
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValue([]);
    await listStreams({});
    expect(spy).toHaveBeenCalledOnce();
    const args = spy.mock.calls[0][0]!;
    expect(args.orderBy).toEqual([{ streamId: "desc" }]);
  });

  it("applies primary sender asc ordering with streamId desc tie-breaker when sender filter is set", async () => {
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValue([]);
    const sender = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    await listStreams({ sender });
    expect(spy).toHaveBeenCalledOnce();
    const args = spy.mock.calls[0][0]!;
    expect(args.orderBy).toEqual([{ sender: "asc" }, { streamId: "desc" }]);
  });

  it("applies primary recipient asc ordering with streamId desc tie-breaker when recipient filter is set", async () => {
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValue([]);
    const recipient = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
    await listStreams({ recipient });
    expect(spy).toHaveBeenCalledOnce();
    const args = spy.mock.calls[0][0]!;
    expect(args.orderBy).toEqual([{ recipient: "asc" }, { streamId: "desc" }]);
  });

  it("applies primary token asc ordering with streamId desc tie-breaker when token filter is set", async () => {
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValue([]);
    const token = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";
    await listStreams({ token });
    expect(spy).toHaveBeenCalledOnce();
    const args = spy.mock.calls[0][0]!;
    expect(args.orderBy).toEqual([{ token: "asc" }, { streamId: "desc" }]);
  });

  it("returns stable ordering across repeated calls", async () => {
    const rows = [
      partialStream({ streamId: 10n }),
      partialStream({ streamId: 5n }),
      partialStream({ streamId: 1n }),
    ];
    vi.spyOn(prisma.stream, "findMany").mockResolvedValue(rows);

    const firstCall = await listStreams({});
    const secondCall = await listStreams({});

    expect(firstCall.streams).toEqual(secondCall.streams);
    expect(firstCall.streams.map((s) => s.streamId)).toEqual([10n, 5n, 1n]);
  });

  it("verifies orderByFromFilter helper output", () => {
    expect(orderByFromFilter({})).toEqual([{ streamId: "desc" }]);
    expect(orderByFromFilter({ sender: "GA..." })).toEqual([{ sender: "asc" }, { streamId: "desc" }]);
    expect(orderByFromFilter({ recipient: "GB..." })).toEqual([{ recipient: "asc" }, { streamId: "desc" }]);
    expect(orderByFromFilter({ token: "CB..." })).toEqual([{ token: "asc" }, { streamId: "desc" }]);
  });
});

describe("statusWhere", () => {
  const now = 1_000n;

  it("matches cancelled streams regardless of the clock", () => {
    expect(statusWhere("cancelled", now)).toEqual({ cancelled: true });
  });

  it("matches pending streams: not cancelled and not yet started", () => {
    expect(statusWhere("pending", now)).toEqual({
      cancelled: false,
      startTime: { gt: now },
    });
  });

  it("matches streaming streams: not cancelled, started, not yet ended", () => {
    expect(statusWhere("streaming", now)).toEqual({
      cancelled: false,
      startTime: { lte: now },
      endTime: { gt: now },
    });
  });

  it("matches completed streams: not cancelled and past the end time", () => {
    expect(statusWhere("completed", now)).toEqual({
      cancelled: false,
      endTime: { lte: now },
    });
  });
});

describe("streams repository filter combinations", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("asserts two filters applied together narrow the result as an intersection", async () => {
    const sender = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const recipient = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";

    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);

    await listStreams({ sender, recipient });

    expect(spy).toHaveBeenCalledOnce();
    const where = spy.mock.calls[0][0]!.where as Record<string, unknown>;

    expect(where.sender).toBe(sender);
    expect(where.recipient).toBe(recipient);
    expect(where).not.toHaveProperty("OR");
  });

  it("asserts a filter combination with no matches returns empty", async () => {
    const sender = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const token = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";

    vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);

    const result = await listStreams({ sender, token, cancelled: true });

    expect(result).toEqual({ streams: [] });
  });

  it("combines sender, recipient, and token filters into a single narrowed query", async () => {
    const sender = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const recipient = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
    const token = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";

    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);

    await listStreams({ sender, recipient, token });

    const where = spy.mock.calls[0][0]!.where as Record<string, unknown>;
    expect(where).toEqual({
      sender,
      recipient,
      token,
    });
  });
});


describe("streams repository amount filters", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("does not constrain totalAmount when neither bound is given", async () => {
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);
    await listStreams({});
    const where = spy.mock.calls[0][0]!.where as Record<string, unknown>;
    expect(where).not.toHaveProperty("totalAmount");
  });

  it("applies minAmount and maxAmount as an inclusive range on totalAmount", async () => {
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);
    await listStreams({ minAmount: 1000000n, maxAmount: 10000000n });
    const where = spy.mock.calls[0][0]!.where as { totalAmount: { gte: Prisma.Decimal; lte: Prisma.Decimal } };
    expect(where.totalAmount.gte.toString()).toBe("1000000");
    expect(where.totalAmount.lte.toString()).toBe("10000000");
  });

  it("applies a single bound without the other", async () => {
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);
    await listStreams({ minAmount: 5n });
    const where = spy.mock.calls[0][0]!.where as { totalAmount: Record<string, Prisma.Decimal> };
    expect(Object.keys(where.totalAmount)).toEqual(["gte"]);
  });

  it("keeps uint128 bounds exact", async () => {
    const max = 340282366920938463463374607431768211455n;
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);
    await listStreams({ maxAmount: max });
    const where = spy.mock.calls[0][0]!.where as { totalAmount: { lte: Prisma.Decimal } };
    expect(where.totalAmount.lte.toFixed()).toBe(max.toString());
  });

  it("applies the same bounds to countStreams", async () => {
    const spy = vi.spyOn(prisma.stream, "count").mockResolvedValueOnce(0);
    await countStreams({ minAmount: 1n, maxAmount: 2n });
    const where = spy.mock.calls[0][0]!.where as { totalAmount: Record<string, Prisma.Decimal> };
    expect(Object.keys(where.totalAmount).sort()).toEqual(["gte", "lte"]);
  });
});

describe("end time range filter (#915)", () => {
  it("applies endsAfter and endsBefore as strict bounds on endTime", async () => {
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);
    await listStreams({ endsAfter: 100n, endsBefore: 200n });
    const where = spy.mock.lastCall![0]!.where as { AND: Array<Record<string, unknown>> };
    expect(where.AND).toEqual([{ endTime: { gt: 100n, lt: 200n } }]);
  });

  it("does not constrain endTime when neither bound is given", async () => {
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);
    await listStreams({});
    const where = spy.mock.lastCall![0]!.where as Record<string, unknown>;
    expect(where).not.toHaveProperty("AND");
  });

  it("keeps the range when a status predicate also constrains endTime", async () => {
    const now = 150n;
    const spy = vi.spyOn(prisma.stream, "findMany").mockResolvedValueOnce([]);
    await listStreams({ status: "streaming", endsBefore: 1_000n }, now);
    const where = spy.mock.lastCall![0]!.where as Record<string, unknown>;
    expect(where).toMatchObject({ cancelled: false, startTime: { lte: now }, endTime: { gt: now } });
    expect(where.AND).toEqual([{ endTime: { lt: 1_000n } }]);
  });

  it("applies the same range to countStreams", async () => {
    const spy = vi.spyOn(prisma.stream, "count").mockResolvedValueOnce(0);
    await countStreams({ endsAfter: 5n });
    const where = spy.mock.lastCall![0]!.where as { AND: Array<Record<string, unknown>> };
    expect(where.AND).toEqual([{ endTime: { gt: 5n } }]);
  });
});
