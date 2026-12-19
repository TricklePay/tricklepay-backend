import { Address, Keypair, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";

const chain = vi.hoisted(() => ({
  getContractEvents: vi.fn(),
  getLatestLedger: vi.fn(),
}));

const indexerState = vi.hoisted(() => ({
  getIndexerPosition: vi.fn(),
  saveIndexerPosition: vi.fn(),
}));

const failedEvents = vi.hoisted(() => ({
  recordFailedEvent: vi.fn(),
  clearFailedEvent: vi.fn(),
}));

const indexedEvents = vi.hoisted(() => ({
  indexedEventFromDecoded: vi.fn((e: unknown) => e),
  recordIndexedEvent: vi.fn(),
}));

const storedRows = new Map<bigint, { streamId: bigint; recipient: string; lastEventId: string }>();
let duplicateCount = 0;

const streamsRepo = vi.hoisted(() => ({
  insertStream: vi.fn(async (input: { streamId: bigint; recipient: string; eventId: string }) => {
    if (storedRows.has(input.streamId)) {
      duplicateCount++;
      return "duplicate";
    }
    storedRows.set(input.streamId, {
      streamId: input.streamId,
      recipient: input.recipient,
      lastEventId: input.eventId,
    });
    return "applied";
  }),
  upsertStream: vi.fn(),
  applyWithdrawal: vi.fn(),
  applyCancellation: vi.fn(),
}));

vi.mock("../../src/db.js", () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
    stream: { findUnique: vi.fn() },
  },
}));
vi.mock("../../src/chain/rpc.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/chain/rpc.js")>();
  return { ...actual, ...chain };
});
vi.mock("../../src/repositories/indexer-state.js", () => indexerState);
vi.mock("../../src/repositories/failed-events.js", () => failedEvents);
vi.mock("../../src/repositories/indexed-events.js", () => indexedEvents);
vi.mock("../../src/repositories/streams.js", () => streamsRepo);
vi.mock("../../src/metrics.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/metrics.js")>();
  return {
    ...actual,
    indexerLedger: { set: vi.fn() },
    indexerLag: { set: vi.fn() },
    indexerEventsProcessed: { inc: vi.fn() },
    indexerEventsFailed: { inc: vi.fn() },
    indexerRunState: { set: vi.fn() },
    rpcErrors: { inc: vi.fn() },
  };
});

const { Poller } = await import("../../src/indexer/poller.js");

const SENDER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const TOKEN = "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7";
const CONTRACT = "CDMB62RVYAXJJNYYH7K442SHSAJIXTZ6K7JANGSMQF2T7MHCTVSK75SW";
const TX_HASH = "batch1234567890abcdef1234567890abcdef1234567890abcdef1234567890ab";

function sym(name: string): xdr.ScVal {
  return xdr.ScVal.scvSymbol(name);
}

function buildBatchCreatedEvents(count: number) {
  const recipients: string[] = [];
  const events: rpc.Api.EventResponse[] = [];

  for (let i = 1; i <= count; i++) {
    const recipient = Keypair.random().publicKey();
    recipients.push(recipient);
    events.push({
      type: "contract" as rpc.Api.EventType,
      ledger: 56300001,
      ledgerClosedAt: "2026-01-15T12:00:00Z",
      contractId: CONTRACT as never,
      id: `0241800000000000000-${String(i).padStart(10, "0")}`,
      transactionIndex: 1,
      operationIndex: 1,
      inSuccessfulContractCall: true,
      txHash: TX_HASH,
      topic: [
        sym("created"),
        Address.fromString(SENDER).toScVal(),
        Address.fromString(recipient).toScVal(),
      ],
      value: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: sym("cliff_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000000")) }),
        new xdr.ScMapEntry({ key: sym("created_at"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000000")) }),
        new xdr.ScMapEntry({ key: sym("end_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700003600")) }),
        new xdr.ScMapEntry({ key: sym("id"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString(String(i))) }),
        new xdr.ScMapEntry({ key: sym("reference"), val: xdr.ScVal.scvBytes(Buffer.alloc(0)) }),
        new xdr.ScMapEntry({ key: sym("start_time"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("1700000000")) }),
        new xdr.ScMapEntry({ key: sym("token"), val: Address.fromString(TOKEN).toScVal() }),
        new xdr.ScMapEntry({ key: sym("total_amount"), val: nativeToScVal(1000n * BigInt(i), { type: "i128" }) }),
      ]),
    });
  }

  return { events, recipients };
}

const config = {
  port: 3000,
  host: "0.0.0.0",
  publicBaseUrl: "http://localhost:3000",
  databaseUrl: "postgresql://localhost/test",
  network: "testnet",
  networkPassphrase: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.stellar.org",
  contractId: CONTRACT,
  pollIntervalMs: 0,
  startLedger: 56300000,
  maxBackoffMs: 60000,
  maxPagesPerTick: 1000,
  lagWarnLedgers: 1000,
  bodyLimit: 1048576,
  queryStringLimit: 2048,
} as unknown as Config;

describe("Poller batch created events (#826)", () => {
  beforeEach(() => {
    storedRows.clear();
    duplicateCount = 0;
    vi.clearAllMocks();
    indexerState.getIndexerPosition.mockResolvedValue(null);
    chain.getLatestLedger.mockResolvedValue(56300010);
  });

  it("indexes all 20 Created events from one transaction and treats replay as a no-op", async () => {
    const { events, recipients } = buildBatchCreatedEvents(20);
    chain.getContractEvents.mockResolvedValue({
      events,
      latestLedger: 56300010,
      cursor: "batch-cursor",
    });

    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      child: vi.fn(),
    } as any;
    log.child.mockReturnValue(log);

    const poller = new Poller({} as rpc.Server, config, log);
    (poller as any).running = true;

    await (poller as any).tick({ lastLedger: 56300000 });

    expect(storedRows.size).toBe(20);
    expect(duplicateCount).toBe(0);
    for (let i = 1; i <= 20; i++) {
      expect(storedRows.get(BigInt(i))).toEqual({
        streamId: BigInt(i),
        recipient: recipients[i - 1],
        lastEventId: `0241800000000000000-${String(i).padStart(10, "0")}`,
      });
    }

    // Replay the exact same page: all 20 should be duplicates (no-op).
    await (poller as any).tick({ lastLedger: 56300000 });
    expect(storedRows.size).toBe(20);
    expect(duplicateCount).toBe(20);
  });
});
