import { rpc } from "@stellar/stellar-sdk";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../../src/config.js";
import { prisma } from "../../src/db.js";
import { Poller } from "../../src/indexer/poller.js";
import capture from "../fixtures/get-events.json" with { type: "json" };

// Integration test for poller recovery after a database failure in the middle of
// a page. Under the current poller contract a failed event is recorded in
// FailedEvent and skipped so one bad event cannot hold the cursor hostage, while
// every successfully applied event still advances the position. Replaying the
// page or retrying the failed event must not double-apply anything.

const url = process.env.DATABASE_URL;
const enabled = !!url;

const CONTRACT_ID = "CDMB62RVYAXJJNYYH7K442SHSAJIXTZ6K7JANGSMQF2T7MHCTVSK75SW";
const PASSPHRASE = "Test SDF Network ; September 2015";
const CHAIN_HEAD = 56999999;

const captured = rpc.parseRawEvents(capture.result as unknown as rpc.Api.RawGetEventsResponse);

// Stream IDs from the captured events
const STREAM_ID_1 = 42n;

// Event IDs from fixture
const CREATED_EVENT_ID = "0241050272077447168-0000000001";
const WITHDRAWAL_EVENT_ID = "0241383411213664256-0000000001";
const CANCELLED_EVENT_ID = "0241763760638787584-0000000001";

const CURSOR = "0241763773516349440-0000000001";
const TOTAL_AMOUNT = "100000000000000";
const WITHDRAWN_AMOUNT = "25000000000000";
const WITHDRAWN_LEDGER = 56201455;
const CANCELLED_LEDGER = 56290012;

const config: Config = {
  port: 3000,
  host: "0.0.0.0",
  databaseUrl: url ?? "",
  network: "testnet",
  networkPassphrase: PASSPHRASE,
  rpcUrl: "https://soroban-testnet.stellar.org",
  contractId: CONTRACT_ID,
  pollIntervalMs: 0,
  startLedger: 56000000,
  maxBackoffMs: 60000,
  maxPagesPerTick: 1,
  bodyLimit: 1048576,
  queryStringLimit: 2048,
  compressionThresholdBytes: 1024,
  trustedProxies: [],
  rateLimitAllowlist: [],
  rateLimitMax: 100,
  rateLimitWindowMs: 60000,
  readinessRetryAfterSeconds: 10,
  readyMaxStalenessMs: 0,
  publicBaseUrl: "http://127.0.0.1:3000",
  metricsToken: undefined,
  enableDocsUi: true,
  connectionTimeoutMs: 30000,
  summaryCacheTtlMs: 30000,
  tokenListCacheTtlMs: 2000,
  lagWarnLedgers: 0,
};

const logger = pino({ level: "silent" });

function mockServer(events: rpc.Api.EventResponse[]) {
  return {
    getLatestLedger: async () => ({ sequence: CHAIN_HEAD, id: "abc123" }),
    getEvents: async () => ({
      events,
      latestLedger: CHAIN_HEAD,
      cursor: CURSOR,
    }),
  } as unknown as rpc.Server;
}

function initialPosition() {
  return { startLedger: 56000000, lastLedger: 55999999 };
}

async function cleanup() {
  if (!enabled) return;
  await prisma.indexerState.deleteMany();
  await prisma.failedEvent.deleteMany();
  await prisma.stream.deleteMany({
    where: { streamId: STREAM_ID_1 },
  });
}

beforeEach(async () => {
  await cleanup();
});

afterAll(async () => {
  await cleanup();
});

describe("poller recovery from mid-page failure", () => {
  it("recovers from database failure after processing first event, does not double-apply", async () => {
    if (!enabled) return;

    // We'll simulate a page with 3 events: created, withdrawn, cancelled
    // The database will fail after the first event (created) is applied
    // On recovery, the page is replayed but the first event should be skipped (idempotent)

    const events = [
      captured.events[0], // created event for stream 42
      captured.events[1], // withdrawn event for stream 42
      captured.events[2], // cancelled event for stream 42
    ];

    let applyCount = 0;
    let shouldFail = true;

    // Create a mock RPC server
    const mockServer = {
      getLatestLedger: async () => ({ sequence: CHAIN_HEAD, id: "abc123" }),
      getEvents: async () => ({
        events,
        latestLedger: CHAIN_HEAD,
        cursor: "0241763773516349440-0000000001",
      }),
    } as unknown as rpc.Server;

    const config: Config = {
      port: 3000,
      host: "0.0.0.0",
      databaseUrl: url,
      network: "testnet",
      networkPassphrase: PASSPHRASE,
      rpcUrl: "https://soroban-testnet.stellar.org",
      contractId: CONTRACT_ID,
      pollIntervalMs: 0,
      startLedger: 56000000,
      maxBackoffMs: 60000,
      maxPagesPerTick: 1,
      bodyLimit: 1048576,
      queryStringLimit: 2048,
      compressionThresholdBytes: 1024,
      trustedProxies: [],
      rateLimitAllowlist: [],
      rateLimitMax: 100,
      rateLimitWindowMs: 60000,
      readinessRetryAfterSeconds: 10,
      readyMaxStalenessMs: 300000,
      enableDocsUi: true,
      publicBaseUrl: "http://localhost:3000",
      metricsToken: undefined,
      connectionTimeoutMs: 30000,
      summaryCacheTtlMs: 30000,
      lagWarnLedgers: 0,
    };

    const logger = pino({ level: "silent" });
    const poller = new Poller(mockServer, config, logger);

    // Inject a custom prisma transaction that fails after first event
    const originalTransaction = prisma.$transaction.bind(prisma);
    prisma.$transaction = (async (callback: any) => {
      applyCount++;
      if (shouldFail && applyCount === 2) {
        // Fail on the second event (withdrawn)
        throw new Error("Simulated database connection lost");
      }
      return originalTransaction(callback);
    }) as any;

    try {
      const poller = new Poller(server, config, logger);
      await (poller as any).tick(initialPosition());
    } finally {
      (prisma as unknown as { $transaction: typeof prisma.$transaction }).$transaction =
        originalTransaction;
    }

    const streamAfterFailure = await prisma.stream.findUnique({
      where: { streamId: STREAM_ID_1 },
    });
    expect(streamAfterFailure).not.toBeNull();
    expect(streamAfterFailure!.totalAmount.toString()).toBe(TOTAL_AMOUNT);
    expect(streamAfterFailure!.withdrawn.toString()).toBe("0");
    expect(streamAfterFailure!.cancelled).toBe(false);
    expect(streamAfterFailure!.lastEventId).toBe(CREATED_EVENT_ID);

    const failedWithdrawal = await prisma.failedEvent.findUnique({
      where: { eventId: WITHDRAWAL_EVENT_ID },
    });
    expect(failedWithdrawal).not.toBeNull();
    expect(failedWithdrawal!.kind).toBe("withdrawn");
    expect(failedWithdrawal!.failureCount).toBe(1);

    const stateAfterFailure = await prisma.indexerState.findFirst();
    expect(stateAfterFailure).not.toBeNull();
    expect(stateAfterFailure!.cursor).toBe(CURSOR);
    expect(stateAfterFailure!.lastLedger).toBe(56123890);

    const recoveryPoller = new Poller(server, config, logger);
    await (recoveryPoller as any).tick(initialPosition());

    const streamFinal = await prisma.stream.findUnique({
      where: { streamId: STREAM_ID_1 },
    });
    expect(streamFinal).not.toBeNull();
    expect(streamFinal!.totalAmount.toString()).toBe(TOTAL_AMOUNT);
    expect(streamFinal!.withdrawn.toString()).toBe(WITHDRAWN_AMOUNT);
    expect(streamFinal!.lastEventId).toBe(WITHDRAWAL_EVENT_ID);
    expect(streamFinal!.updatedLedger).toBe(WITHDRAWN_LEDGER);

    const cleared = await prisma.failedEvent.findUnique({
      where: { eventId: WITHDRAWAL_EVENT_ID },
    });
    expect(cleared).toBeNull();

    // Replaying the same page once more must leave the withdrawal untouched.
    const idempotentPoller = new Poller(server, config, logger);
    await (idempotentPoller as any).tick(initialPosition());
    const streamReplayed = await prisma.stream.findUnique({
      where: { streamId: STREAM_ID_1 },
    });
    expect(streamReplayed!.withdrawn.toString()).toBe(WITHDRAWN_AMOUNT);

    const stateFinal = await prisma.indexerState.findFirst();
    expect(stateFinal).not.toBeNull();
    expect(stateFinal!.cursor).toBe(CURSOR);
  });

  it("does not advance lastLedger past unapplied events during failure", async () => {
    if (!enabled) return;

    const events = [
      captured.events[0], // ledger 56000001 - created
      captured.events[1], // ledger 56201455 - withdrawn  
      captured.events[2], // ledger 56290013 - cancelled
    ];

    let eventCount = 0;

    // Create a mock RPC server
    const mockServer = {
      getLatestLedger: async () => ({ sequence: CHAIN_HEAD, id: "abc123" }),
      getEvents: async () => ({
        events,
        latestLedger: CHAIN_HEAD,
        cursor: "test-cursor",
      }),
    } as unknown as rpc.Server;

    const config: Config = {
      port: 3000,
      host: "0.0.0.0",
      databaseUrl: url,
      network: "testnet",
      networkPassphrase: PASSPHRASE,
      rpcUrl: "https://soroban-testnet.stellar.org",
      contractId: CONTRACT_ID,
      pollIntervalMs: 0,
      startLedger: 56000000,
      maxBackoffMs: 60000,
      maxPagesPerTick: 1,
      bodyLimit: 1048576,
      queryStringLimit: 2048,
      compressionThresholdBytes: 1024,
      trustedProxies: [],
      rateLimitAllowlist: [],
      rateLimitMax: 100,
      rateLimitWindowMs: 60000,
      readinessRetryAfterSeconds: 10,
      readyMaxStalenessMs: 300000,
      enableDocsUi: true,
      publicBaseUrl: "http://localhost:3000",
      metricsToken: undefined,
      connectionTimeoutMs: 30000,
      summaryCacheTtlMs: 30000,
      lagWarnLedgers: 0,
    };

    const logger = pino({ level: "silent" });

    // Inject failure after first event
    const originalTransaction = prisma.$transaction.bind(prisma);
    prisma.$transaction = (async (callback: any) => {
      eventCount++;
      if (eventCount === 2) {
        // Fail on second event
        throw new Error("Database failure");
      }
      return originalTransaction(callback);
    }) as any;

    const poller = new Poller(mockServer, config, logger);

    try {
      const poller = new Poller(server, config, logger);
      await (poller as any).tick(initialPosition());
    } finally {
      (prisma as unknown as { $transaction: typeof prisma.$transaction }).$transaction =
        originalTransaction;
    }

    const stream = await prisma.stream.findUnique({ where: { streamId: STREAM_ID_1 } });
    expect(stream).not.toBeNull();
    expect(stream!.cancelled).toBe(false);
    expect(stream!.withdrawn.toString()).toBe(WITHDRAWN_AMOUNT);
    expect(stream!.lastEventId).toBe(WITHDRAWAL_EVENT_ID);

    const failedCancellation = await prisma.failedEvent.findUnique({
      where: { eventId: CANCELLED_EVENT_ID },
    });
    expect(failedCancellation).not.toBeNull();
    expect(failedCancellation!.kind).toBe("cancelled");

    const state = await prisma.indexerState.findFirst();
    expect(state).not.toBeNull();
    // The failed cancellation at 56290012 must not be credited: the position
    // stops at the last event that actually applied.
    expect(state!.lastLedger).toBe(WITHDRAWN_LEDGER);
    expect(state!.lastLedger).toBeLessThan(CANCELLED_LEDGER);
    expect(state!.cursor).toBe(CURSOR);
  });

  it("replays page without double-counting metrics after recovery", async () => {
    if (!enabled) return;

    const events = [captured.events[0], captured.events[1]];

    let firstRun = true;

    const mockServer = {
      getLatestLedger: async () => ({ sequence: CHAIN_HEAD, id: "abc123" }),
      getEvents: async () => ({
        events,
        latestLedger: CHAIN_HEAD,
        cursor: "cursor-1",
      }),
    } as unknown as rpc.Server;

    const config: Config = {
      port: 3000,
      host: "0.0.0.0",
      databaseUrl: url,
      network: "testnet",
      networkPassphrase: PASSPHRASE,
      rpcUrl: "https://soroban-testnet.stellar.org",
      contractId: CONTRACT_ID,
      pollIntervalMs: 0,
      startLedger: 56000000,
      maxBackoffMs: 60000,
      maxPagesPerTick: 1,
      bodyLimit: 1048576,
      queryStringLimit: 2048,
      compressionThresholdBytes: 1024,
      trustedProxies: [],
      rateLimitAllowlist: [],
      rateLimitMax: 100,
      rateLimitWindowMs: 60000,
      readinessRetryAfterSeconds: 10,
      readyMaxStalenessMs: 300000,
      enableDocsUi: true,
      publicBaseUrl: "http://localhost:3000",
      metricsToken: undefined,
      connectionTimeoutMs: 30000,
      summaryCacheTtlMs: 30000,
      lagWarnLedgers: 0,
    };

    const logger = pino({ level: "silent" });

    // Inject failure on first run, success on second
    const originalTransaction = prisma.$transaction.bind(prisma);
    prisma.$transaction = (async (callback: any) => {
      if (firstRun) {
        firstRun = false;
        throw new Error("First run fails");
      }
      return originalTransaction(callback);
    }) as any;

    const poller1 = new Poller(mockServer, config, logger);

    try {
      const poller1 = new Poller(server, config, logger);
      await (poller1 as any).tick(initialPosition());

      const streamAfterFailure = await prisma.stream.findUnique({
        where: { streamId: STREAM_ID_1 },
      });
      expect(streamAfterFailure).toBeNull();
      expect(await prisma.failedEvent.count({
        where: { eventId: { in: [CREATED_EVENT_ID, WITHDRAWAL_EVENT_ID] } },
      })).toBe(2);

      failTransactions = false;
      const poller2 = new Poller(server, config, logger);
      await (poller2 as any).tick(initialPosition());

      const stream1 = await prisma.stream.findUnique({ where: { streamId: STREAM_ID_1 } });
      expect(stream1).not.toBeNull();
      expect(stream1!.totalAmount.toString()).toBe(TOTAL_AMOUNT);
      expect(stream1!.withdrawn.toString()).toBe(WITHDRAWN_AMOUNT);
      expect(stream1!.lastEventId).toBe(WITHDRAWAL_EVENT_ID);
      expect(await prisma.failedEvent.count({
        where: { eventId: { in: [CREATED_EVENT_ID, WITHDRAWAL_EVENT_ID] } },
      })).toBe(0);

      // And replaying again still does not double-count the withdrawal.
      const poller3 = new Poller(server, config, logger);
      await (poller3 as any).tick(initialPosition());
      const streamReplayed = await prisma.stream.findUnique({
        where: { streamId: STREAM_ID_1 },
      });
      expect(streamReplayed!.withdrawn.toString()).toBe(WITHDRAWN_AMOUNT);
    } finally {
      (prisma as unknown as { $transaction: typeof prisma.$transaction }).$transaction =
        originalTransaction;
    }
  });

  it("handles a mixed page with valid, malformed, and unknown events", async () => {
    if (!enabled) return;

    const malformedBase = captured.events[2];
    const malformed = {
      ...malformedBase,
      id: "malformed-mixed-854",
      txHash: "mixed-malformed-tx-hash-854",
      topic: malformedBase.topic.slice(0, 1),
    } as unknown as rpc.Api.EventResponse;
    const unknown = captured.events[4];
    const events = [captured.events[0], captured.events[1], malformed, unknown];
    const server = mockServer(events);

    const poller = new Poller(server, config, logger);
    await (poller as any).tick(initialPosition());

    const stream = await prisma.stream.findUnique({ where: { streamId: STREAM_ID_1 } });
    expect(stream).not.toBeNull();
    expect(stream!.totalAmount.toString()).toBe(TOTAL_AMOUNT);
    expect(stream!.withdrawn.toString()).toBe(WITHDRAWN_AMOUNT);
    expect(stream!.lastEventId).toBe(WITHDRAWAL_EVENT_ID);

    const failed = await prisma.failedEvent.findMany();
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      eventId: malformed.id,
      kind: "malformed",
      streamId: "0",
      ledger: malformed.ledger,
      txHash: malformed.txHash,
    });

    const unknownFailure = await prisma.failedEvent.findUnique({
      where: { eventId: unknown.id },
    });
    expect(unknownFailure).toBeNull();

    const state = await prisma.indexerState.findFirst();
    expect(state).not.toBeNull();
    expect(state!.cursor).toBe(CURSOR);
    expect(state!.lastLedger).toBe(WITHDRAWN_LEDGER);
  });
});
