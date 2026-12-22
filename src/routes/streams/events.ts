// GET /streams/:id/events: the indexed event history of one stream.

import type { FastifyInstance } from "fastify";

import { QueryTimeoutError } from "../../db.js";
import { DEFAULT_LIMIT, MAX_LIMIT } from "../../lib/pagination.js";
import { bigIntToStringNullable, sendError } from "../../lib/response.js";
import { isStreamIdOutOfRange, parseStreamId } from "../../lib/stream-id.js";
import { listIndexedEvents, listIndexedEventsWithCumulative, type DecimalField, type IndexedEventKind, type IndexedEventRecord } from "../../repositories/indexed-events.js";
import { getStream } from "../../repositories/streams.js";
import {
  ERROR_SCHEMA_ID,
  RATE_LIMITED_RESPONSE_SCHEMA_ID,
  SERVER_ERROR_RESPONSE_SCHEMA_ID,
  STREAM_EVENT_HISTORY_RESPONSE_SCHEMA_ID,
} from "../../schema.js";

export function registerStreamEventsRoute(app: FastifyInstance): void {
  app.get(
    "/streams/:id/events",
    {
      schema: {
        summary: "Get stream event history",
        description:
          "Returns the indexed event history for a single stream in ascending chain order. " +
          "The event ids are TOID-index values, so the array is deterministic and replay-safe. " +
          "Pass cumulative=true to include running withdrawal totals computed by the database. " +
          `Results are paginated: at most \`limit\` events (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}) are returned. ` +
          "When more events exist, the X-Next-Cursor response header holds the cursor for the next page.",
        tags: ["streams"],
        params: {
          type: "object",
          required: ["id"],
          properties: {
            id: {
              type: "string",
              description: "Stream id (uint64, decimal string).",
              examples: ["42"],
            },
          },
        },
        querystring: {
          type: "object",
          properties: {
            kind: {
              type: "string",
              enum: ["created", "withdrawn", "cancelled", "topped_up", "recipient_transferred"],
              description:
                "Return only events of this kind; any other value returns 400. Applied in the database, " +
                "before the running total of cumulative=true is computed.",
            },
            cumulative: {
              type: "boolean",
              description:
                "When true, every event also carries cumulativeWithdrawn: the amount withdrawn from the stream " +
                "up to and including that event, computed by the database over the whole history (so later pages " +
                "keep the correct total). Combined with kind, only events of that kind are summed: " +
                "kind=withdrawn gives the same totals, any other kind gives 0. Default false.",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: MAX_LIMIT,
              default: DEFAULT_LIMIT,
              description: `Page size (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
            },
            cursor: {
              type: "string",
              minLength: 1,
              maxLength: 64,
              description: "The X-Next-Cursor header from the previous page.",
            },
          },
          additionalProperties: false,
        },
        response: {
          200: { $ref: STREAM_EVENT_HISTORY_RESPONSE_SCHEMA_ID },
          400: { $ref: ERROR_SCHEMA_ID },
          404: { $ref: ERROR_SCHEMA_ID },
          429: { $ref: RATE_LIMITED_RESPONSE_SCHEMA_ID },
          500: { $ref: SERVER_ERROR_RESPONSE_SCHEMA_ID },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const {
        kind,
        cumulative,
        limit = DEFAULT_LIMIT,
        cursor,
      } = (request.query as { kind?: string; cumulative?: boolean; limit?: number; cursor?: string }) ?? {};
      const streamId = parseStreamId(id);
      if (streamId === null) {
        if (isStreamIdOutOfRange(id)) {
          return sendError(reply, request, 404, "NOT_FOUND", "stream not found");
        }
        return sendError(reply, request, 400, "VALIDATION_ERROR", "invalid stream id");
      }

      const validKinds: readonly string[] = [
        "created",
        "withdrawn",
        "cancelled",
        "topped_up",
        "recipient_transferred",
      ];
      if (kind !== undefined && !validKinds.includes(kind)) {
        return sendError(reply, request, 400, "VALIDATION_ERROR", "invalid event kind");
      }

      let stream;
      try {
        stream = await getStream({ streamId });
      } catch (err) {
        if (err instanceof QueryTimeoutError) {
          return sendError(reply, request, 500, "INTERNAL_SERVER_ERROR", "internal server error");
        }
        throw err;
      }
      if (!stream) {
        return sendError(reply, request, 404, "NOT_FOUND", "stream not found");
      }

      // Fetch one extra row to learn whether another page follows.
      const page = { limit: limit + 1, ...(cursor === undefined ? {} : { after: cursor }) };
      const rows: (IndexedEventRecord & { cumulativeWithdrawn?: DecimalField | null })[] = cumulative
        ? await listIndexedEventsWithCumulative(streamId, kind as IndexedEventKind | undefined, page)
        : await listIndexedEvents(streamId, kind as IndexedEventKind | undefined, page);
      const events = rows.slice(0, limit);
      if (rows.length > limit) {
        reply.header("X-Next-Cursor", events[events.length - 1].eventId);
      }

      reply.header("Cache-Control", "public, max-age=30");
      return events.map((event) => {
        const base = {
          eventId: event.eventId,
          kind: event.kind,
          streamId: event.streamId,
          ledger: event.ledger,
          txHash: event.txHash,
          sender: event.sender ?? null,
          recipient: event.recipient ?? null,
          destination: event.destination ?? null,
          token: event.token ?? null,
          totalAmount: bigIntToStringNullable(event.totalAmount),
          amount: bigIntToStringNullable(event.amount),
          recipientAmount: bigIntToStringNullable(event.recipientAmount),
          senderRefund: bigIntToStringNullable(event.senderRefund),
          startTime: bigIntToStringNullable(event.startTime),
          endTime: bigIntToStringNullable(event.endTime),
          cliffTime: bigIntToStringNullable(event.cliffTime),
          closedAt: bigIntToStringNullable(event.closedAt),
        };
        if (cumulative && "cumulativeWithdrawn" in event) {
          return {
            ...base,
            cumulativeWithdrawn: bigIntToStringNullable(event.cumulativeWithdrawn),
          };
        }
        return base;
      });
    },
  );
}
