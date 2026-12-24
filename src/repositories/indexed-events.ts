// Repository module for indexed contract event history and audit trails.
//
// Manages database persistence and querying of historical stream events,
// providing access to event timelines, decoded parameters, and ledger metadata
// for auditing and stream history inspection.
//
// Direct database access is confined to this repository layer: all reads and
// writes to the indexed_events table in PostgreSQL must flow through these
// functions rather than calling the database client directly.

import type { Prisma } from "@prisma/client";
import { prisma, withQueryTimeout, measureRepositoryCall } from "../db.js";
import type { StreamEvent } from "../chain/events.js";

export type IndexedEventKind =
  | "created"
  | "withdrawn"
  | "cancelled"
  | "topped_up"
  | "recipient_transferred";

export type DecimalField = Prisma.Decimal | bigint | number | string;

export interface IndexedEventRecord {
  eventId: string;
  kind: IndexedEventKind;
  streamId: string;
  ledger: number;
  txHash: string;
  sender: string | null;
  recipient: string | null;
  destination: string | null;
  token: string | null;
  totalAmount: DecimalField | null;
  amount: DecimalField | null;
  recipientAmount: DecimalField | null;
  senderRefund: DecimalField | null;
  startTime: bigint | null;
  endTime: bigint | null;
  cliffTime: bigint | null;
  closedAt: bigint | null;
}

/** One page of a stream's events: rows after the `after` event id, at most `limit`. */
export interface IndexedEventPage {
  limit: number;
  after?: string;
}

// Inclusive ledger bounds for an event history query. Either bound may be
// omitted. Applied after running totals are computed, so cumulative figures
// still cover the whole history.
export interface LedgerRange {
  fromLedger?: number;
  toLedger?: number;
}

export async function listIndexedEvents(
  streamId: bigint,
  kind?: IndexedEventKind,
  page?: IndexedEventPage,
  ledgers?: LedgerRange,
): Promise<IndexedEventRecord[]> {
  return measureRepositoryCall("listIndexedEvents", async () => {
  const where: Prisma.IndexedEventWhereInput = {
    streamId: streamId.toString(),
  };
  if (kind !== undefined) {
    where.kind = kind;
  }
  if (page?.after !== undefined) {
    where.eventId = { gt: page.after };
  }
  if (ledgers?.fromLedger !== undefined || ledgers?.toLedger !== undefined) {
    where.ledger = {
      ...(ledgers.fromLedger !== undefined ? { gte: ledgers.fromLedger } : {}),
      ...(ledgers.toLedger !== undefined ? { lte: ledgers.toLedger } : {}),
    };
  }
  const rows = await withQueryTimeout(
    prisma.indexedEvent.findMany({
      where,
      orderBy: { eventId: "asc" },
      ...(page ? { take: page.limit } : {}),
    }),
  );
  return rows as unknown as IndexedEventRecord[];
  });
}

// Fetches events with cumulative withdrawal amounts computed via a window
// function. The running total accumulates only for withdrawal events; created
// and cancelled events carry null for the cumulative field.
export async function listIndexedEventsWithCumulative(
  streamId: bigint,
  kind?: IndexedEventKind,
  page?: IndexedEventPage,
  ledgers?: LedgerRange,
): Promise<(IndexedEventRecord & { cumulativeWithdrawn: DecimalField | null })[]> {
  const streamIdStr = streamId.toString();
  const kindFilter = kind !== undefined ? `AND kind = '${kind}'` : "";
  
  // Use a window function to compute running withdrawal totals in order.
  // Only withdrawal events carry an amount; other events get null.
  // The totals are computed over the whole history first and the page is cut
  // afterwards, so a later page still carries the correct running total. The
  // ledger range is applied the same way, after the totals.
  const query = `
    WITH history AS (
    SELECT 
      "eventId",
      "kind",
      "streamId",
      "ledger",
      "txHash",
      "sender",
      "recipient",
      "token",
      "totalAmount",
      "amount",
      "recipientAmount",
      "senderRefund",
      "startTime",
      "endTime",
      "cliffTime",
      "closedAt",
      SUM(CASE WHEN kind = 'withdrawn' THEN COALESCE("amount", 0) ELSE 0 END) 
        OVER (ORDER BY "eventId" ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) 
        AS "cumulativeWithdrawn"
    FROM "IndexedEvent"
    WHERE "streamId" = $1 ${kindFilter}
    )
    SELECT * FROM history
    WHERE ($2::text IS NULL OR "eventId" > $2::text)
      AND ($3::int IS NULL OR "ledger" >= $3::int)
      AND ($4::int IS NULL OR "ledger" <= $4::int)
    ORDER BY "eventId" ASC
    ${page ? "LIMIT $5" : ""}
  `;

  const params: unknown[] = [
    streamIdStr,
    page?.after ?? null,
    ledgers?.fromLedger ?? null,
    ledgers?.toLedger ?? null,
  ];
  if (page) params.push(page.limit);
  const rows = await withQueryTimeout(
    prisma.$queryRawUnsafe(query, ...params),
  );
  return rows as (IndexedEventRecord & { cumulativeWithdrawn: DecimalField | null })[];
}

export function indexedEventFromDecoded(event: StreamEvent): IndexedEventRecord {
  return {
    eventId: event.id,
    kind: event.kind,
    streamId: event.streamId.toString(),
    ledger: event.ledger,
    txHash: event.txHash,
    sender: "sender" in event ? event.sender : null,
    recipient: "recipient" in event ? event.recipient : "newRecipient" in event ? event.newRecipient : null,
    destination: "destination" in event ? event.destination : null,
    token: "token" in event ? event.token : null,
    totalAmount: "totalAmount" in event ? event.totalAmount : "newTotalAmount" in event ? event.newTotalAmount : null,
    amount: "amount" in event ? event.amount : "addedAmount" in event ? event.addedAmount : null,
    recipientAmount: "recipientAmount" in event ? event.recipientAmount : null,
    senderRefund: "senderRefund" in event ? event.senderRefund : null,
    startTime: "startTime" in event ? event.startTime : null,
    endTime: "endTime" in event ? event.endTime : "newEndTime" in event ? event.newEndTime : null,
    cliffTime: "cliffTime" in event ? event.cliffTime : null,
    closedAt: event.closedAt,
  };
}

export interface AccountEventFeedOptions {
  kind?: IndexedEventKind;
  /** Opaque cursor: an eventId. The page returns events with eventId < cursor. */
  cursor?: string;
  limit?: number;
}

export const DEFAULT_ACCOUNT_EVENT_LIMIT = 50;
export const MAX_ACCOUNT_EVENT_LIMIT = 100;

/**
 * Returns indexed events where the given address appears as sender or
 * recipient, newest first (descending eventId). Supports cursor-based
 * pagination and optional kind filter.
 */
export async function listIndexedEventsByAccount(
  address: string,
  opts: AccountEventFeedOptions = {},
): Promise<IndexedEventRecord[]> {
  return measureRepositoryCall("listIndexedEventsByAccount", async () => {
    const limit = Math.min(opts.limit ?? DEFAULT_ACCOUNT_EVENT_LIMIT, MAX_ACCOUNT_EVENT_LIMIT);
    const where: Prisma.IndexedEventWhereInput = {
      OR: [{ sender: address }, { recipient: address }],
    };
    if (opts.kind !== undefined) {
      where.kind = opts.kind;
    }
    if (opts.cursor !== undefined) {
      where.eventId = { lt: opts.cursor };
    }
    const rows = await withQueryTimeout(
      prisma.indexedEvent.findMany({
        where,
        orderBy: { eventId: "desc" },
        take: limit + 1,
      }),
    );
    return rows as unknown as IndexedEventRecord[];
  });
}

export async function recordIndexedEvent(
  record: IndexedEventRecord,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  await measureRepositoryCall("recordIndexedEvent", async () => {
    const db = tx ?? prisma;
    await db.indexedEvent.createMany({
      data: record as unknown as Prisma.IndexedEventCreateManyInput,
      skipDuplicates: true,
    });
  });
}

