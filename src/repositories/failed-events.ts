// Repository module for failed event records and indexing error tracking.
//
// Manages database persistence and queries for contract events that failed to
// decode or apply during indexing. Tracks failure counts, error details, and
// resolution status so operators and replay tooling can diagnose and retry stuck
// events.
//
// Direct database access is confined to this repository layer: all queries and
// mutations against the failed_events table in PostgreSQL must flow through
// these functions rather than calling the database client directly.

import type { Prisma } from "@prisma/client";

import type { StreamEvent } from "../chain/events.js";

import { prisma, measureRepositoryCall } from "../db.js";

import { failedEventBacklog } from "../metrics.js";

export interface FailedEventInput {
  // The RPC event id — unique per event on chain and used as the primary key.
  eventId: string;
  // The decoded event kind, or "unknown" when the event could not be decoded.
  kind: string;
  // The stream id as a string (bigint cannot be stored directly in JSON/text).
  streamId: string | null;
  ledger: number;
  // Transaction hash when available; older callers may omit it.
  txHash?: string | null;
  // The error message from the most recent failure.
  error: string;
}

// Records (or updates) a failed event. The row is upserted so that repeated
// failures increment `failureCount` and refresh `error` rather than inserting
// duplicate rows. `firstFailedAt` is only written on the initial insert.
export async function recordFailedEvent(input: FailedEventInput): Promise<void> {
  await measureRepositoryCall("recordFailedEvent", async () => {
    await prisma.failedEvent.upsert({
      where: { eventId: input.eventId },
      create: {
        eventId: input.eventId,
        kind: input.kind,
        streamId: input.streamId,
        ledger: input.ledger,
        txHash: input.txHash ?? null,
        error: input.error,
        failureCount: 1,
      },
      update: {
        txHash: input.txHash ?? undefined,
        error: input.error,
        failureCount: { increment: 1 },
      },
    });
  });
}

// Returns the total count of unresolved failed events.
export async function countFailedEvents(): Promise<number> {
  const count = await prisma.failedEvent.count();
  failedEventBacklog.set(count);
  return count;
}

// Refresh telemetry without allowing a metrics-only query failure to interrupt
// indexing or replay after the underlying event operation has completed.
export async function refreshFailedEventBacklog(): Promise<void> {
  try {
    await countFailedEvents();
  } catch {
    // Keep the last observed gauge value until the database is reachable again.
  }
}

// Removes the failed-event row for an event that subsequently applied cleanly.
// Called after a successful apply so operators can see only truly stuck events.
export async function clearFailedEvent(
  { eventId }: { eventId: string },
  tx: Prisma.TransactionClient = prisma,
): Promise<void> {
  await tx.failedEvent.deleteMany({ where: { eventId } });
}

// Returns failed events ordered by oldest failure timestamp, rotating rows
// that were just retried behind newer candidates. Used by the status route and
// replay tooling to expose the backlog without starving newer failures.
export async function listFailedEvents({ limit = 100, afterLedger }: { limit?: number; afterLedger?: number } = {}) {
  return measureRepositoryCall("listFailedEvents", () =>
    prisma.failedEvent.findMany({
      where: afterLedger === undefined ? undefined : { ledger: { gt: afterLedger } },
      orderBy: [{ lastFailedAt: "asc" }, { ledger: "asc" }, { eventId: "asc" }],
      take: limit,
    })
  );
}

// Returns a single failed event row by its eventId, or null when not found.
export async function getFailedEventById(eventId: string) {
  return measureRepositoryCall("getFailedEventById", () =>
    prisma.failedEvent.findUnique({ where: { eventId } })
  );
}

// Builds a FailedEventInput from a decoded event and an error.
export function failedEventFromDecoded(
  event: StreamEvent,
  error: unknown,
): FailedEventInput {
  return {
    eventId: event.id,
    kind: event.kind,
    streamId: event.streamId.toString(),
    ledger: event.ledger,
    txHash: event.txHash,
    error: error instanceof Error ? error.message : String(error),
  };
}

export interface PruneFailedEventsOptions {
  olderThan: Date;
  dryRun?: boolean;
}

export interface PruneFailedEventsResult {
  deletedCount: number;
  dryRun: boolean;
  cutoff: Date;
}

// Prunes failed events whose firstFailedAt timestamp is older than the given cutoff.
// In dry-run mode, counts the eligible records without deleting them.
export async function pruneFailedEvents(
  options: PruneFailedEventsOptions,
): Promise<PruneFailedEventsResult> {
  const { olderThan: cutoff, dryRun = false } = options;
  if (dryRun) {
    const count = await prisma.failedEvent.count({
      where: {
        firstFailedAt: { lt: cutoff },
      },
    });
    return { deletedCount: count, dryRun: true, cutoff };
  }

  const result = await prisma.failedEvent.deleteMany({
    where: {
      firstFailedAt: { lt: cutoff },
    },
  });
  await refreshFailedEventBacklog();
  return { deletedCount: result.count, dryRun: false, cutoff };
}
