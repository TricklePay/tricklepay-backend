// GET /tokens: each distinct token with its stream count and total amount,
// paginated with limit and an opaque cursor.

import type { FastifyInstance } from "fastify";

import { ifNoneMatchMatches, weakEtagFromBody } from "../../lib/etag.js";
import { DEFAULT_LIMIT, MAX_LIMIT, MIN_LIMIT, PaginationValidationError, parseLimit } from "../../lib/pagination.js";
import { sendError } from "../../lib/response.js";
import { decodeTokenCursor, encodeTokenCursor, listTokens } from "../../repositories/streams.js";
import { normalizeAddress } from "../../lib/address.js";
import { streamEventBus } from "../../event-bus.js";
import { tokenListCacheRequests } from "../../metrics.js";
import {
  ERROR_SCHEMA_ID,
  RATE_LIMITED_RESPONSE_SCHEMA_ID,
  SERVER_ERROR_RESPONSE_SCHEMA_ID,
  TOKEN_LIST_RESPONSE_SCHEMA_ID,
} from "../../schema.js";

interface TokensQuery {
  sender?: string;
  recipient?: string;
  limit?: string;
  cursor?: string;
}

interface TokensPayload {
  tokens: Awaited<ReturnType<typeof listTokens>>;
  nextCursor?: string;
  limit: number;
}

export function registerTokensRoute(app: FastifyInstance, tokenCacheTtlMs: number): void {
  let cached: { key: string; payload: TokensPayload; createdAt: number } | null = null;
  let inFlight: Promise<TokensPayload> | null = null;
  let inFlightKey: string | null = null;

  const unsubscribe = streamEventBus.onAnyStreamUpdate(() => {
    cached = null;
    inFlight = null;
    inFlightKey = null;
  });
  app.addHook("onClose", async () => unsubscribe());

  app.get<{ Querystring: TokensQuery }>(
    "/tokens",
    {
      schema: {
        summary: "List distinct tokens",
        description:
          "Returns each distinct token with its stream count and total streamed amount across all streams, including completed and cancelled ones. " +
          "Totals are aggregated in the database over decimal columns, so they never lose precision. " +
          "Use sender or recipient to narrow the aggregation to streams matching that account. " +
          `Results are ordered by token address and paginated: at most \`limit\` tokens (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}) are returned. ` +
          "When more tokens exist, nextCursor holds the cursor for the next page.",
        tags: ["streams"],
        querystring: {
          type: "object",
          properties: {
            sender: {
              type: "string",
              description: "Only aggregate streams sent by this Stellar address.",
            },
            recipient: {
              type: "string",
              description: "Only aggregate streams sent to this Stellar address.",
            },
            limit: {
              type: "string",
              description: `Maximum results to return. Capped at ${MAX_LIMIT}. Defaults to ${DEFAULT_LIMIT}.`,
              examples: ["10"],
            },
            cursor: {
              type: "string",
              minLength: 1,
              maxLength: 512,
              description: "Opaque cursor returned as nextCursor by a previous response.",
            },
          },
          additionalProperties: false,
        },
        response: {
          200: { $ref: TOKEN_LIST_RESPONSE_SCHEMA_ID },
          304: { type: "null" },
          400: { $ref: ERROR_SCHEMA_ID },
          429: { $ref: RATE_LIMITED_RESPONSE_SCHEMA_ID },
          500: { $ref: SERVER_ERROR_RESPONSE_SCHEMA_ID },
        },
      },
    },
    async (request, reply) => {
      const filter: { sender?: string; recipient?: string } = {};
      for (const field of ["sender", "recipient"] as const) {
        const raw = request.query[field];
        if (raw === undefined) continue;
        const normalized = normalizeAddress(raw);
        if (!normalized) {
          return reply.code(400).send({
            code: "VALIDATION_ERROR",
            error: `invalid ${field} address`,
            requestId: request.id,
          });
        }
        filter[field] = normalized;
      }

      let limit: number;
      try {
        limit = parseLimit(request.query.limit);
      } catch (err) {
        if (err instanceof PaginationValidationError) {
          return sendError(reply, request, 400, "VALIDATION_ERROR", err.message);
        }
        throw err;
      }
      // A zero-size page could never advance the cursor, so it is rejected.
      if (limit < MIN_LIMIT) {
        return sendError(reply, request, 400, "VALIDATION_ERROR", "invalid limit");
      }

      let after: string | undefined;
      if (request.query.cursor !== undefined) {
        const decoded = decodeTokenCursor(request.query.cursor);
        if (decoded === null) {
          return sendError(reply, request, 400, "VALIDATION_ERROR", "invalid cursor");
        }
        after = decoded;
      }

      // Same weak ETag and conditional handling for cached and fresh responses.
      const respond = (payload: TokensPayload) => {
        const etag = weakEtagFromBody(payload);
        reply.header("ETag", etag);
        if (ifNoneMatchMatches(request.headers["if-none-match"], etag)) {
          return reply.code(304).send();
        }
        return payload;
      };

      const key = JSON.stringify({ filter, limit, after });
      const now = Date.now();
      if (tokenCacheTtlMs > 0 && cached?.key === key) {
        const ageMs = now - cached.createdAt;
        if (ageMs >= 0 && ageMs < tokenCacheTtlMs) {
          tokenListCacheRequests.inc({ result: "hit" });
          const maxAgeSeconds = Math.floor((tokenCacheTtlMs - ageMs) / 1000);
          reply.header("Cache-Control", `public, max-age=${maxAgeSeconds}`);
          return respond(cached.payload);
        }
      }

      tokenListCacheRequests.inc({ result: "miss" });
      if (inFlight === null || inFlightKey !== key) {
        // Fetch one extra row to learn whether another page follows.
        inFlight = listTokens(filter, { limit: limit + 1, ...(after === undefined ? {} : { after }) }).then((rows) => {
          const tokens = rows.slice(0, limit);
          const nextCursor = rows.length > limit ? encodeTokenCursor(tokens[tokens.length - 1].token) : undefined;
          return { tokens, ...(nextCursor === undefined ? {} : { nextCursor }), limit };
        });
        inFlightKey = key;
      }
      const currentPromise = inFlight;
      const currentKey = key;
      try {
        const payload = await currentPromise;
        if (tokenCacheTtlMs > 0) {
          cached = { key: currentKey, payload, createdAt: Date.now() };
        }
        reply.header(
          "Cache-Control",
          tokenCacheTtlMs > 0
            ? `public, max-age=${Math.floor(tokenCacheTtlMs / 1000)}`
            : "public, max-age=30",
        );
        return respond(payload);
      } finally {
        if (inFlight === currentPromise) {
          inFlight = null;
          inFlightKey = null;
        }
      }
    },
  );
}
