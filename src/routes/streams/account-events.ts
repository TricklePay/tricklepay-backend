// GET /accounts/:address/events: paginated indexed event feed for one address.

import type { FastifyInstance } from "fastify";

import { normalizeAddress } from "../../lib/address.js";
import { bigIntToStringNullable, sendError } from "../../lib/response.js";
import {
  DEFAULT_ACCOUNT_EVENT_LIMIT,
  listIndexedEventsByAccount,
  MAX_ACCOUNT_EVENT_LIMIT,
  type IndexedEventKind,
} from "../../repositories/indexed-events.js";
import {
  ACCOUNT_EVENT_FEED_RESPONSE_SCHEMA_ID,
  ERROR_SCHEMA_ID,
  RATE_LIMITED_RESPONSE_SCHEMA_ID,
  SERVER_ERROR_RESPONSE_SCHEMA_ID,
} from "../../schema.js";

const VALID_KINDS: readonly string[] = [
  "created",
  "withdrawn",
  "cancelled",
  "topped_up",
  "recipient_transferred",
];

export function registerAccountEventsRoute(app: FastifyInstance): void {
  app.get(
    "/accounts/:address/events",
    {
      schema: {
        summary: "Get account activity feed",
        description:
          "Returns indexed events where the given address appears as sender or recipient, " +
          "newest first. Supports cursor-based pagination and filtering by event kind.",
        tags: ["streams"],
        params: {
          type: "object",
          required: ["address"],
          properties: {
            address: {
              type: "string",
              description: "Stellar account public key or contract address.",
              examples: ["GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"],
            },
          },
        },
        querystring: {
          type: "object",
          properties: {
            kind: {
              type: "string",
              enum: ["created", "withdrawn", "cancelled", "topped_up", "recipient_transferred"],
              description: "Filter events by kind.",
            },
            limit: {
              type: "string",
              description: `Maximum number of events to return (1–${MAX_ACCOUNT_EVENT_LIMIT}). Defaults to ${DEFAULT_ACCOUNT_EVENT_LIMIT}.`,
            },
            cursor: {
              type: "string",
              description: "Opaque pagination cursor returned by a previous response.",
            },
          },
          additionalProperties: false,
        },
        response: {
          200: { $ref: ACCOUNT_EVENT_FEED_RESPONSE_SCHEMA_ID },
          400: { $ref: ERROR_SCHEMA_ID },
          429: { $ref: RATE_LIMITED_RESPONSE_SCHEMA_ID },
          500: { $ref: SERVER_ERROR_RESPONSE_SCHEMA_ID },
        },
      },
    },
    async (request, reply) => {
      const { address } = request.params as { address: string };
      const { kind, limit: limitRaw, cursor } = (request.query as {
        kind?: string;
        limit?: string;
        cursor?: string;
      });

      const normalized = normalizeAddress(address);
      if (!normalized) {
        return sendError(reply, request, 400, "VALIDATION_ERROR", "invalid address");
      }

      if (kind !== undefined && !VALID_KINDS.includes(kind)) {
        return sendError(reply, request, 400, "VALIDATION_ERROR", "invalid event kind");
      }

      let limit = DEFAULT_ACCOUNT_EVENT_LIMIT;
      if (limitRaw !== undefined) {
        const parsed = Number(limitRaw);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_ACCOUNT_EVENT_LIMIT) {
          return sendError(
            reply,
            request,
            400,
            "VALIDATION_ERROR",
            `limit must be an integer between 1 and ${MAX_ACCOUNT_EVENT_LIMIT}`,
          );
        }
        limit = parsed;
      }

      const rows = await listIndexedEventsByAccount(normalized, {
        kind: kind as IndexedEventKind | undefined,
        cursor,
        limit,
      });

      // The repository fetches limit+1 to detect whether a next page exists.
      const hasMore = rows.length > limit;
      const events = hasMore ? rows.slice(0, limit) : rows;
      const nextCursor = hasMore ? events[events.length - 1]?.eventId : undefined;

      reply.header("Cache-Control", "public, max-age=30");

      return {
        events: events.map((event) => ({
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
        })),
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      };
    },
  );
}
