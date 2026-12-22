// GET /tokens: each distinct token with its stream count and total amount.

import type { FastifyInstance } from "fastify";

import { ifNoneMatchMatches, weakEtagFromBody } from "../../lib/etag.js";
import { listTokens } from "../../repositories/streams.js";
import { normalizeAddress } from "../../lib/address.js";
import { streamEventBus } from "../../event-bus.js";
import { tokenListCacheRequests } from "../../metrics.js";
import {
  RATE_LIMITED_RESPONSE_SCHEMA_ID,
  SERVER_ERROR_RESPONSE_SCHEMA_ID,
  TOKEN_LIST_RESPONSE_SCHEMA_ID,
} from "../../schema.js";

interface TokensQuery {
  sender?: string;
  recipient?: string;
}

export function registerTokensRoute(app: FastifyInstance, tokenCacheTtlMs: number): void {
  let cached: { key: string; payload: Awaited<ReturnType<typeof listTokens>>; createdAt: number } | null = null;
  let inFlight: Promise<Awaited<ReturnType<typeof listTokens>>> | null = null;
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
          "Use sender or recipient to narrow the aggregation to streams matching that account.",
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
          },
          additionalProperties: false,
        },
        response: {
          200: { $ref: TOKEN_LIST_RESPONSE_SCHEMA_ID },
          304: { type: "null" },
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

      // Same weak ETag and conditional handling for cached and fresh responses.
      const respond = (payload: Awaited<ReturnType<typeof listTokens>>) => {
        const etag = weakEtagFromBody(payload);
        reply.header("ETag", etag);
        if (ifNoneMatchMatches(request.headers["if-none-match"], etag)) {
          return reply.code(304).send();
        }
        return payload;
      };

      const key = JSON.stringify(filter);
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
        inFlight = listTokens(filter);
        inFlightKey = key;
      }
      const currentPromise = inFlight;
      const currentKey = key;
      try {
        const tokens = await currentPromise;
        if (tokenCacheTtlMs > 0) {
          cached = { key: currentKey, payload: tokens, createdAt: Date.now() };
        }
        reply.header(
          "Cache-Control",
          tokenCacheTtlMs > 0
            ? `public, max-age=${Math.floor(tokenCacheTtlMs / 1000)}`
            : "public, max-age=30",
        );
        return respond(tokens);
      } finally {
        if (inFlight === currentPromise) {
          inFlight = null;
          inFlightKey = null;
        }
      }
    },
  );
}
