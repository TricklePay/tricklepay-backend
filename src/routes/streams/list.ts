// GET /streams: paginated, filtered list of streams with a weak ETag.

import type { FastifyInstance } from "fastify";

import { sendError } from "../../lib/response.js";
import { ifNoneMatchMatches, weakEtagFromBody } from "../../lib/etag.js";
import { serializeStreamsCsv, STREAM_CSV_COLUMNS, wantsCsvResponse } from "../../lib/csv.js";
import { PaginationValidationError, parsePagination } from "../../lib/pagination.js";
import { mapStreamResponse, parseFields } from "../../lib/stream-view.js";
import { parseStreamId } from "../../lib/stream-id.js";
import {
  parseAmount,
  parseAtTimestamp,
  parseCancelled,
  parseIncludeTotal,
  parseReferenceFilter,
} from "../../lib/stream-query.js";
import { normalizeAddress } from "../../lib/address.js";
import { nowSeconds } from "../../lib/time.js";
import { countStreams, decodeCursor, listStreams } from "../../repositories/streams.js";
import {
  ERROR_SCHEMA_ID,
  RATE_LIMITED_RESPONSE_SCHEMA_ID,
  SERVER_ERROR_RESPONSE_SCHEMA_ID,
  STREAM_LIST_RESPONSE_SCHEMA_ID,
} from "../../schema.js";

// Above this offset a scan gets expensive enough that callers should page
// through results in order or narrow them with filters instead.
export const MAX_OFFSET = 10000;

type StreamStatus = "pending" | "streaming" | "completed" | "cancelled";

// Mirrors the `querystring` JSON schema on GET /streams below field for
// field, so a parameter renamed in one place without the other is a compile
// error instead of a silently-undefined value at runtime.
interface ListStreamsQuery {
  ids?: string;
  sender?: string;
  recipient?: string;
  participant?: string;
  token?: string;
  limit?: string;
  offset?: string;
  includeTotal?: string;
  cancelled?: string;
  status?: StreamStatus;
  cursor?: string;
  minAmount?: string;
  maxAmount?: string;
  sort?: string;
  sortDirection?: "asc" | "desc";
  fields?: string;
  format?: "csv" | "json";
  reference?: string;
  createdAfterLedger?: string;
  createdBeforeLedger?: string;
  startsAfter?: string;
  startsBefore?: string;
  endsAfter?: string;
  endsBefore?: string;
}

export function registerListStreamsRoute(app: FastifyInstance): void {
  app.get<{ Querystring: ListStreamsQuery }>(
    "/streams",
    {
      attachValidation: true,
      schema: {
        summary: "List streams",
        description:
          "Returns a paginated list of token streams. Optionally filter by sender, recipient, or token address; " +
          "ids accepts up to 100 comma-separated uint64 stream ids; unknown ids are omitted. " +
          "address filters accept lowercase and whitespace-padded spellings and are normalized before matching. " +
          "Use the opaque cursor returned by previous responses for stable pagination under concurrent inserts; " +
          "when cursor is provided, offset is ignored and offset ceiling checks are skipped. " +
          "Results are returned in a stable deterministic order: when filtering by sender, recipient, or token, " +
          "results are ordered by that address ascending, then by stream id descending to break ties. " +
          "Unfiltered queries (or queries filtered only by cancellation status) are ordered by stream id descending. " +
          "Stream id is the final tie-breaker in all cases so pagination is cacheable and repeatable. " +
          "Responses carry a weak ETag derived from the body; send it back as If-None-Match to get a 304 with no body when nothing changed.",
        tags: ["streams"],
        querystring: {
          type: "object",
          properties: {
            ids: {
              type: "string",
              description:
                "Comma-separated uint64 stream ids (1 to 100 entries). Invalid ids or more than 100 entries return 400. " +
                "Unknown ids are omitted and duplicates return one stream. Other filters and pagination still apply; " +
                "use limit=100 to retrieve up to 100 matches in one page.",
              examples: ["1,2,3"],
            },
            sender: {
              type: "string",
              description:
                "Filter by sender Stellar address. Trimmed and uppercased before matching.",
              examples: ["GBLDDFU4L4AUB67M7NDS56VMMW7N6N5Q5T6XQIQG45Q6S6BZYF2K36L7"],
            },
            recipient: {
              type: "string",
              description:
                "Filter by recipient Stellar address. Trimmed and uppercased before matching.",
              examples: ["GBLDDFU4L4AUB67M7NDS56VMMW7N6N5Q5T6XQIQG45Q6S6BZYF2K36L7"],
            },
            participant: {
              type: "string",
              description: "Filter streams where the address is either the sender or recipient.",
            },
            token: {
              type: "string",
              description:
                "Filter by token contract Stellar address. Trimmed and uppercased before matching.",
              examples: ["CDLZFC3SYJYDZT7K67VZ75HPJVIEWCEUNGXQZOFQIX22EOCDOB5GQQM6"],
            },
            limit: {
              type: "string",
              description: "Maximum results to return. Capped at 100. Defaults to 50.",
              examples: ["10"],
            },
            offset: {
              type: "string",
              description: `Zero-based offset for pagination. Defaults to 0 and must not exceed ${MAX_OFFSET}.`,
              examples: ["50"],
            },
            includeTotal: {
              type: "string",
              enum: ["true", "false"],
              description:
                "When true, the response includes the total number of streams matching the filters. " +
                "Defaults to false, which skips the count query and omits total from the response.",
              examples: ["true"],
            },
            cancelled: {
              type: "string",
              enum: ["true", "false"],
              description:
                "Filter by cancellation status. Omit to return both cancelled and active streams.",
            },
            status: {
              type: "string",
              enum: ["pending", "streaming", "completed", "cancelled"],
              description:
                "Filter by lifecycle status. pending: not yet started, streaming: currently active, " +
                "completed: ended naturally, cancelled: terminated early. Combines with other filters.",
            },
            cursor: {
              type: "string",
              description:
                "Opaque cursor returned by a previous list response. Use this to fetch the next page " +
                "with stable ordering under concurrent inserts. Takes precedence over offset when both are provided.",
            },
            minAmount: {
              type: "string",
              description: "Filter streams with total amount greater than or equal to this value (non-negative integer string).",
              examples: ["1000000"],
            },
            maxAmount: {
              type: "string",
              description: "Filter streams with total amount less than or equal to this value (non-negative integer string).",
              examples: ["10000000"],
            },
            sort: {
              type: "string",
              enum: ["streamId", "endTime", "totalAmount", "createdLedger"],
              description:
                "Sort key for server-side ordering. streamId (default): descending stream id, " +
                "endTime: stream end time, totalAmount: total stream amount, createdLedger: ledger where stream was created. " +
                "Cursors encode the sort key for stable pagination. " +
                "Performance note: streamId uses existing compound indexes when combined with sender/recipient/token filters. " +
                "Other sort keys may require full table scans on large datasets without dedicated indexes.",
              examples: ["endTime"],
            },
            sortDirection: {
              type: "string",
              enum: ["asc", "desc"],
              description: "Sort direction. Defaults to desc. Applies to the sort key; streamId tiebreaker follows the same direction.",
              examples: ["desc"],
            },
            fields: {
              type: "string",
              description: "Comma-separated list of fields to include in each stream object. Valid fields: id, sender, recipient, token, totalAmount, withdrawn, vested, withdrawable, locked, progress, startTime, endTime, cliffTime, cancelled, status, createdLedger, updatedLedger. Omit to return all fields.",
              examples: ["id,status,withdrawable"],
            },
            format: {
              type: "string",
              enum: ["json", "csv"],
              description: "Response format. Overrides the Accept header when present.",
            },
            reference: {
              type: "string",
              description:
                "Filter by exact stream reference bytes. Accepts either 0x-prefixed hex (e.g. 0x696e762d31) or UTF-8 text (e.g. inv-1), up to 64 bytes.",
              examples: ["inv-42", "0x696e762d3432"],
            },
            createdAfterLedger: { type: "string", description: "Only streams created after this ledger." },
            createdBeforeLedger: { type: "string", description: "Only streams created before this ledger." },
            startsAfter: { type: "string", description: "Only streams starting after this Unix timestamp." },
            startsBefore: { type: "string", description: "Only streams starting before this Unix timestamp." },
            endsAfter: {
              type: "string",
              description:
                "Only streams whose end time is strictly after this Unix timestamp (seconds, non-negative integer). " +
                "Applied in the database query and combinable with status, the other filters and cursor paging. " +
                "An invalid value returns 400.",
              examples: ["1767225600"],
            },
            endsBefore: {
              type: "string",
              description:
                "Only streams whose end time is strictly before this Unix timestamp (seconds, non-negative integer). " +
                "Applied in the database query and combinable with status, the other filters and cursor paging. " +
                "An invalid value returns 400.",
              examples: ["1767830400"],
            },
          },
          additionalProperties: false,
        },
        response: {
          200: { $ref: STREAM_LIST_RESPONSE_SCHEMA_ID },
          304: { type: "null" },
          400: { $ref: ERROR_SCHEMA_ID },
          429: { $ref: RATE_LIMITED_RESPONSE_SCHEMA_ID },
          500: { $ref: SERVER_ERROR_RESPONSE_SCHEMA_ID },
        },
      },
    },
    async (request, reply) => {
      if (request.validationError) {
        return sendError(
          reply,
          request,
          400,
          "VALIDATION_ERROR",
          request.validationError.message,
        );
      }
      const query = request.query;

      let limit: number;
      let offset: number;
      try {
        ({ limit, offset } = parsePagination(query));
      } catch (err) {
        if (err instanceof PaginationValidationError) {
          return sendError(reply, request, 400, "VALIDATION_ERROR", err.message);
        }
        throw err;
      }

      let cursor: string | bigint | undefined;
      if (query.cursor !== undefined) {
        const decoded = decodeCursor(query.cursor);
        if (decoded === null) {
          return sendError(reply, request, 400, "VALIDATION_ERROR", "invalid cursor");
        }
        const encodedSortData =
          decoded.sortKey !== undefined ||
          decoded.sortDirection !== undefined ||
          decoded.sortValue !== undefined;
        const hasSortQuery = query.sort !== undefined || query.sortDirection !== undefined;
        cursor =
          encodedSortData || hasSortQuery ? query.cursor : decoded.streamId;
      }

      // Validate and parse sort parameters
      let sortKey: "streamId" | "endTime" | "totalAmount" | "createdLedger" | undefined;
      if (query.sort !== undefined) {
        if (!["streamId", "endTime", "totalAmount", "createdLedger"].includes(query.sort)) {
          return sendError(
            reply,
            request,
            400,
            "VALIDATION_ERROR",
            "sort must be one of: streamId, endTime, totalAmount, createdLedger",
          );
        }
        sortKey = query.sort as "streamId" | "endTime" | "totalAmount" | "createdLedger";
      }

      let sortDirection: "asc" | "desc" | undefined;
      if (query.sortDirection !== undefined) {
        if (!["asc", "desc"].includes(query.sortDirection)) {
          return sendError(reply, request, 400, "VALIDATION_ERROR", "sortDirection must be asc or desc");
        }
        sortDirection = query.sortDirection;
      }

      const usingCursor = cursor !== undefined;
      if (!usingCursor && offset > MAX_OFFSET) {
        return sendError(
          reply,
          request,
          400,
          "VALIDATION_ERROR",
          `offset must not exceed ${MAX_OFFSET}. Page through results in order with limit and offset, ` +
            "or narrow them with the sender, recipient, and token filters, or use the returned cursor for stable pagination.",
        );
      }

      const filter: {
        ids?: bigint[];
        sender?: string;
        recipient?: string;
        participant?: string;
        token?: string;
        cancelled?: boolean;
        status?: "pending" | "streaming" | "completed" | "cancelled";
        cursor?: string | bigint;
        minAmount?: bigint;
        maxAmount?: bigint;
        reference?: Uint8Array;
        sortKey?: "streamId" | "endTime" | "totalAmount" | "createdLedger";
        sortDirection?: "asc" | "desc";
        createdAfterLedger?: number;
        createdBeforeLedger?: number;
        startsAfter?: bigint;
        startsBefore?: bigint;
        endsAfter?: bigint;
        endsBefore?: bigint;
      } = {};
      if (query.ids !== undefined) {
        const parts = query.ids.split(",");
        if (parts.length > 100) {
          return sendError(reply, request, 400, "VALIDATION_ERROR", "ids must contain at most 100 stream ids");
        }
        const ids: bigint[] = [];
        for (const part of parts) {
          const id = parseStreamId(part);
          if (id === null) {
            return sendError(reply, request, 400, "VALIDATION_ERROR", "invalid stream id in ids");
          }
          ids.push(id);
        }
        filter.ids = [...new Set(ids)];
      }
      for (const field of ["sender", "recipient", "token"] as const) {
        const raw = query[field];
        if (raw === undefined) continue;
        const normalized = normalizeAddress(raw);
        if (!normalized) {
          return sendError(reply, request, 400, "VALIDATION_ERROR", `invalid ${field} address`);
        }
        filter[field] = normalized;
      }
      if (query.participant !== undefined) {
        if (query.sender !== undefined || query.recipient !== undefined) {
          return sendError(reply, request, 400, "VALIDATION_ERROR", "participant cannot be combined with sender or recipient");
        }
        const normalized = normalizeAddress(query.participant);
        if (!normalized) return sendError(reply, request, 400, "VALIDATION_ERROR", "invalid participant address");
        filter.participant = normalized;
      }
      for (const field of ["createdAfterLedger", "createdBeforeLedger"] as const) {
        if (query[field] === undefined) continue;
        const value = parseAtTimestamp(query[field]);
        if (value === null || value > BigInt(Number.MAX_SAFE_INTEGER)) {
          return sendError(reply, request, 400, "VALIDATION_ERROR", `invalid ${field}`);
        }
        filter[field] = Number(value);
      }
      for (const field of ["startsAfter", "startsBefore", "endsAfter", "endsBefore"] as const) {
        if (query[field] === undefined) continue;
        const value = parseAtTimestamp(query[field]);
        if (value === null) return sendError(reply, request, 400, "VALIDATION_ERROR", `invalid ${field}`);
        filter[field] = value;
      }

      filter.cancelled = parseCancelled(query.cancelled);

      // Parse and validate status filter
      if (query.status) {
        const status = query.status;
        if (status !== "pending" && status !== "streaming" && status !== "completed" && status !== "cancelled") {
          return sendError(reply, request, 400, "VALIDATION_ERROR", "status must be one of: pending, streaming, completed, cancelled");
        }
        filter.status = status;
      }

      filter.cursor = cursor;
      
      // Set sort parameters
      filter.sortKey = sortKey;
      filter.sortDirection = sortDirection;
      
      // Parse amount filters
      const minAmount = parseAmount(query.minAmount);
      if (query.minAmount !== undefined && minAmount === null) {
        return sendError(reply, request, 400, "VALIDATION_ERROR", "invalid minAmount (must be non-negative integer)");
      }
      filter.minAmount = minAmount ?? undefined;
      
      const maxAmount = parseAmount(query.maxAmount);
      if (query.maxAmount !== undefined && maxAmount === null) {
        return sendError(reply, request, 400, "VALIDATION_ERROR", "invalid maxAmount (must be non-negative integer)");
      }
      filter.maxAmount = maxAmount ?? undefined;

      if (query.reference !== undefined) {
        const refBytes = parseReferenceFilter(query.reference);
        if (refBytes === null) {
          return sendError(
            reply,
            request,
            400,
            "VALIDATION_ERROR",
            "invalid reference (must be non-empty UTF-8 or 0x-prefixed hex, at most 64 bytes)",
          );
        }
        filter.reference = refBytes;
      }

      const includeTotal = parseIncludeTotal(query.includeTotal);

      // Parse and validate fields parameter
      const fields = parseFields(query.fields);
      if (query.fields !== undefined && fields === null) {
        return sendError(
          reply,
          request,
          400,
          "VALIDATION_ERROR",
          "invalid fields parameter: one or more field names are not recognized",
        );
      }

      const isCsv = wantsCsvResponse(query.format, request.headers.accept);
      const now = nowSeconds();

      const [listResult, total] = await Promise.all([
        filter.status
          ? listStreams({ ...filter, limit, offset }, now)
          : listStreams({ ...filter, limit, offset }),
        includeTotal && !isCsv
          ? filter.status ? countStreams(filter, now) : countStreams(filter)
          : Promise.resolve(undefined),
      ]);

      reply.header("Cache-Control", "public, max-age=30");

      if (isCsv) {
        const csvColumns = fields && fields.length > 0 ? fields : STREAM_CSV_COLUMNS;
        const csvRows = listResult.streams.map((s) => ({
          ...mapStreamResponse(s, undefined, fields),
          cancelledAt: s.cancelled ? s.endTime.toString() : null,
        }));
        const csv = serializeStreamsCsv(csvRows, csvColumns);
        const etag = weakEtagFromBody({ csv, columns: csvColumns });
        reply.header("ETag", etag);

        if (ifNoneMatchMatches(request.headers["if-none-match"], etag)) {
          return reply.code(304).send();
        }

        const dateTag = new Date().toISOString().slice(0, 10);
        reply.header("Content-Type", "text/csv; charset=utf-8");
        reply.header("Content-Disposition", `attachment; filename="streams-${dateTag}.csv"`);
        return reply.send(csv);
      }

      // Built once and reused for both the ETag and the returned body so the
      // digest is derived from exactly the bytes the client would receive.
      const body = {
        streams: listResult.streams.map((s) => mapStreamResponse(s, undefined, fields)),
        ...(total === undefined ? {} : { total }),
        ...(listResult.nextCursor === undefined ? {} : { nextCursor: listResult.nextCursor }),
        limit,
        offset: usingCursor ? 0 : offset,
      };

      if (total !== undefined) {
        reply.header("X-Total-Count", total.toString());
      }

      if (listResult.nextCursor !== undefined) {
        const nextUrl = new URL(request.raw.url ?? "/streams", "http://localhost");
        nextUrl.searchParams.set("cursor", listResult.nextCursor);
        nextUrl.searchParams.delete("offset");
        reply.header("Link", `<${nextUrl.pathname}${nextUrl.search}>; rel="next"`);
      }
      if (usingCursor) {
        const prevUrl = new URL(request.raw.url ?? "/streams", "http://localhost");
        prevUrl.searchParams.delete("cursor");
        prevUrl.searchParams.set("offset", "0");
        const currentLink = reply.getHeader("Link");
        const prevLink = `<${prevUrl.pathname}${prevUrl.search}>; rel="prev"`;
        reply.header("Link", currentLink ? `${currentLink}, ${prevLink}` : prevLink);
      } else if (offset > 0) {
        const prevUrl = new URL(request.raw.url ?? "/streams", "http://localhost");
        prevUrl.searchParams.set("offset", Math.max(0, offset - limit).toString());
        prevUrl.searchParams.delete("cursor");
        const currentLink = reply.getHeader("Link");
        const prevLink = `<${prevUrl.pathname}${prevUrl.search}>; rel="prev"`;
        reply.header("Link", currentLink ? `${currentLink}, ${prevLink}` : prevLink);
      }

      // ETag includes the fields selection so different field sets get different tags
      const etagInput = query.fields
        ? { ...body, _fields: query.fields }
        : body;
      const etag = weakEtagFromBody(etagInput);
      reply.header("ETag", etag);

      if (ifNoneMatchMatches(request.headers["if-none-match"], etag)) {
        return reply.code(304).send();
      }

      return body;
    },
  );
}
