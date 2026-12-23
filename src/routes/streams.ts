// Registers the GET /streams, GET /streams/summary, GET /tokens, GET /streams/:id/events,
// GET /streams/:id, GET /streams/:id/schedule, and GET /accounts/:address/summary endpoints.
// Each endpoint lives in its own module under routes/streams/; this plugin adds the shared
// schemas once and registers them on the same instance, in the same order as before.

import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import type { Stream } from "@prisma/client";

import {
  DEFAULT_STREAM_SUMMARY_CACHE_TTL_MS,
  DEFAULT_TOKEN_LIST_CACHE_TTL_MS,
} from "../config.js";
import {
  ACCOUNT_STREAM_SUMMARY_SCHEMA_ID,
  ACCOUNT_SUMMARY_RESPONSE_SCHEMA_ID,
  ACCOUNT_EVENT_FEED_RESPONSE_SCHEMA_ID,
  accountStreamSummarySchema,
  accountSummaryResponseSchema,
  accountEventFeedResponseSchema,
  apiErrorSchema,
  ERROR_SCHEMA_ID,
  streamEventHistoryResponseSchema,
  streamEventSchema,
  STREAM_EVENT_HISTORY_RESPONSE_SCHEMA_ID,
  STREAM_EVENT_SCHEMA_ID,
  streamListResponseSchema,
  STREAM_LIST_RESPONSE_SCHEMA_ID,
  streamScheduleResponseSchema,
  STREAM_SCHEDULE_RESPONSE_SCHEMA_ID,
  streamSummaryResponseSchema,
  STREAM_SUMMARY_RESPONSE_SCHEMA_ID,
  streamViewSchema,
  STREAM_VIEW_SCHEMA_ID,
  TOKEN_LIST_RESPONSE_SCHEMA_ID,
  rateLimitedResponseSchema,
  RATE_LIMITED_RESPONSE_SCHEMA_ID,
  serverErrorResponseSchema,
  SERVER_ERROR_RESPONSE_SCHEMA_ID,
  TOKEN_SUMMARY_SCHEMA_ID,
  tokenListResponseSchema,
  tokenSummarySchema,
} from "../schema.js";
import { listIndexedEvents, type IndexedEventKind } from "../repositories/indexed-events.js";
import { normalizeAddress } from "../lib/address.js";
import { nowSeconds } from "../lib/time.js";
import { vestedAmount, withdrawableAmount } from "../lib/vesting.js";
import { DEFAULT_STREAM_SUMMARY_CACHE_TTL_MS } from "../config.js";

// Above this offset a scan gets expensive enough that callers should page
// through results in order or narrow them with filters instead.
const MAX_OFFSET = 10000;

// Weak ETag for list responses, derived from the serialized body so it changes
// whenever any returned field changes (streams, total, nextCursor, pagination).
// "Weak" (W/) is correct here: the body is byte-identical between revalidations
// for the same data, but we only guarantee semantic equivalence, matching the
// detail route's revalidation model without a per-row version column.
function weakEtagFromBody(body: unknown): string {
  const digest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  return `W/"${digest}"`;
}

type StreamStatus = "pending" | "streaming" | "completed" | "cancelled";

interface ListStreamsQuery {
  ids?: string;
  sender?: string;
  recipient?: string;
  token?: string;
  limit?: string;
  offset?: string;
  includeTotal?: string;
  cancelled?: string;
  status?: StreamStatus;
  cursor?: string;
  minAmount?: string;
  maxAmount?: string;
  fields?: string;
}


function parseIncludeTotal(raw: string | undefined): boolean {
  return raw === "true";
}

function parseAtTimestamp(raw: string | undefined): bigint | null {
  if (raw === undefined) return null;

  const value = raw.trim();
  if (value.length === 0 || !/^\d+$/.test(value)) return null;

  try {
    const parsed = BigInt(value);
    if (parsed < 0n || parsed > MAX_UINT64) return null;
    return parsed;
  } catch {
    return null;
  }
}

const DEFAULT_SCHEDULE_POINTS = 50;
const MIN_SCHEDULE_POINTS = 2;
const MAX_SCHEDULE_POINTS = 100;

function computeSchedulePoints(stream: Stream, targetPoints = DEFAULT_SCHEDULE_POINTS) {
  const count = Math.max(MIN_SCHEDULE_POINTS, Math.min(targetPoints, MAX_SCHEDULE_POINTS));
  const startTime = stream.startTime;
  const endTime = stream.endTime;
  const cliffTime = stream.cliffTime;
  const total = BigInt(stream.totalAmount.toString());

  if (endTime <= startTime) {
    const v = vestedAmount(total, startTime, endTime, cliffTime, startTime);
    return [
      {
        time: startTime.toString(),
        amount: v.toString(),
        vested: v.toString(),
      },
    ];
  }

  const duration = endTime - startTime;
  const hasCliff = cliffTime > startTime && cliffTime < endTime;

  const candidateTimes = new Set<bigint>();
  for (let i = 0; i < count; i++) {
    const t = startTime + (duration * BigInt(i)) / BigInt(count - 1);
    candidateTimes.add(t);
  }

  if (hasCliff && !candidateTimes.has(cliffTime)) {
    let closest: bigint | null = null;
    let minDiff: bigint | null = null;
    for (const t of candidateTimes) {
      if (t === startTime || t === endTime) continue;
      const diff = t > cliffTime ? t - cliffTime : cliffTime - t;
      if (minDiff === null || diff < minDiff) {
        minDiff = diff;
        closest = t;
      }
    }
    if (closest !== null) {
      candidateTimes.delete(closest);
    }
    candidateTimes.add(cliffTime);
  }

  const sortedTimes = Array.from(candidateTimes).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return sortedTimes.map((t) => {
    const v = vestedAmount(total, startTime, endTime, cliffTime, t);
    return {
      time: t.toString(),
      amount: v.toString(),
      vested: v.toString(),
    };
  });
}

function parseCancelled(raw: string | undefined): boolean | undefined {
  if (raw === "true") return true;
  if (raw === "false") return false;
  return undefined;
}

// Parses an amount string (non-negative integer). Returns null if invalid, negative, decimal, or non-numeric.
function parseAmount(raw: string | undefined): bigint | null {
  if (raw === undefined) return null;
  const value = raw.trim();
  if (value.length === 0 || !/^\d+$/.test(value)) return null;
  try {
    const parsed = BigInt(value);
    if (parsed < 0n) return null;
    return parsed;
  } catch {
    return null;
  }
}

const SUMMARY_STATUSES = ["pending", "streaming", "completed", "cancelled"] as const;

type SummaryEntry = { count: number; totalAmount: string; withdrawn: string };
type SummaryPayload = Record<StreamStatus, SummaryEntry>;

function summarizeAccountStreams(streams: Stream[], now: bigint) {
  let totalAmount = 0n;
  let withdrawn = 0n;
  let vested = 0n;
  let withdrawable = 0n;

  for (const stream of streams) {
    const streamTotal = BigInt(stream.totalAmount.toString());
    const streamWithdrawn = BigInt(stream.withdrawn.toString());
    const streamVested = vestedAmount(
      streamTotal,
      stream.startTime,
      stream.endTime,
      stream.cliffTime,
      now,
    );
    const streamWithdrawable = withdrawableAmount(streamVested, streamWithdrawn);

    totalAmount += streamTotal;
    withdrawn += streamWithdrawn;
    vested += streamVested;
    withdrawable += streamWithdrawable;
  }

  return {
    count: streams.length,
    totalAmount: totalAmount.toString(),
    total: totalAmount.toString(),
    withdrawn: withdrawn.toString(),
    vested: vested.toString(),
    withdrawable: withdrawable.toString(),
  };
}

export type StreamRoutesOptions = {
  summaryCacheTtlMs?: number;
  tokenListCacheTtlMs?: number;
};

export async function streamRoutes(
  app: FastifyInstance,
  opts: StreamRoutesOptions = {},
): Promise<void> {
  const summaryCacheTtlMs = opts.summaryCacheTtlMs ?? DEFAULT_STREAM_SUMMARY_CACHE_TTL_MS;
  let cachedSummary: { payload: SummaryPayload; createdAt: number } | null = null;
  let inFlightSummary: Promise<SummaryPayload> | null = null;

  // Ensure the shared schemas are available whether this plugin is registered
  // on a full server (which calls addSchema centrally) or a bare Fastify
  // instance in tests. Fastify deduplicates by $id, so calling addSchema when
  // the schema is already present throws; we guard against that here.
  if (!app.getSchema(STREAM_VIEW_SCHEMA_ID)) app.addSchema(streamViewSchema);
  if (!app.getSchema(STREAM_LIST_RESPONSE_SCHEMA_ID)) app.addSchema(streamListResponseSchema);
  if (!app.getSchema(STREAM_SUMMARY_RESPONSE_SCHEMA_ID)) {
    app.addSchema(streamSummaryResponseSchema);
  }
  if (!app.getSchema(STREAM_EVENT_SCHEMA_ID)) app.addSchema(streamEventSchema);
  if (!app.getSchema(STREAM_EVENT_HISTORY_RESPONSE_SCHEMA_ID)) {
    app.addSchema(streamEventHistoryResponseSchema);
  }
  if (!app.getSchema(TOKEN_SUMMARY_SCHEMA_ID)) {
    app.addSchema(tokenSummarySchema);
  }
  if (!app.getSchema(TOKEN_LIST_RESPONSE_SCHEMA_ID)) {
    app.addSchema(tokenListResponseSchema);
  }
  if (!app.getSchema(ACCOUNT_STREAM_SUMMARY_SCHEMA_ID)) {
    app.addSchema(accountStreamSummarySchema);
  }
  if (!app.getSchema(ACCOUNT_SUMMARY_RESPONSE_SCHEMA_ID)) {
    app.addSchema(accountSummaryResponseSchema);
  }
  if (!app.getSchema(ACCOUNT_EVENT_FEED_RESPONSE_SCHEMA_ID)) {
    app.addSchema(accountEventFeedResponseSchema);
  }
  if (!app.getSchema(STREAM_SCHEDULE_RESPONSE_SCHEMA_ID)) {
    app.addSchema(streamScheduleResponseSchema);
  }
  if (!app.getSchema(ERROR_SCHEMA_ID)) app.addSchema(apiErrorSchema);
  if (!app.getSchema(RATE_LIMITED_RESPONSE_SCHEMA_ID)) app.addSchema(rateLimitedResponseSchema);
  if (!app.getSchema(SERVER_ERROR_RESPONSE_SCHEMA_ID)) app.addSchema(serverErrorResponseSchema);

  registerListStreamsRoute(app);
  registerStreamSummaryRoute(app, summaryCacheTtlMs);
  registerTokensRoute(app, tokenListCacheTtlMs);
  registerStreamEventsRoute(app);
  registerStreamDetailRoute(app);
  registerStreamScheduleRoute(app);
  registerAccountSummaryRoute(app);
  registerAccountEventsRoute(app);
}
