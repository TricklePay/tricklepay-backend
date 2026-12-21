// GET /tokens: each distinct token with its stream count and total amount,
// paginated with limit and an opaque cursor.

import type { FastifyInstance } from "fastify";

import { DEFAULT_LIMIT, MAX_LIMIT, MIN_LIMIT, PaginationValidationError, parseLimit } from "../../lib/pagination.js";
import { sendError } from "../../lib/response.js";
import { decodeTokenCursor, encodeTokenCursor, listTokens } from "../../repositories/streams.js";
import {
  ERROR_SCHEMA_ID,
  RATE_LIMITED_RESPONSE_SCHEMA_ID,
  SERVER_ERROR_RESPONSE_SCHEMA_ID,
  TOKEN_LIST_RESPONSE_SCHEMA_ID,
} from "../../schema.js";

export function registerTokensRoute(app: FastifyInstance): void {
  app.get(
    "/tokens",
    {
      schema: {
        summary: "List distinct tokens",
        description:
          "Returns each distinct token with its stream count and total streamed amount across all streams, including completed and cancelled ones. " +
          "Totals are aggregated in the database over decimal columns, so they never lose precision. " +
          `Results are ordered by token address and paginated: at most \`limit\` tokens (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}) are returned. ` +
          "When more tokens exist, nextCursor holds the cursor for the next page.",
        tags: ["streams"],
        querystring: {
          type: "object",
          properties: {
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
          400: { $ref: ERROR_SCHEMA_ID },
          429: { $ref: RATE_LIMITED_RESPONSE_SCHEMA_ID },
          500: { $ref: SERVER_ERROR_RESPONSE_SCHEMA_ID },
        },
      },
    },
    async (request, reply) => {
      const query = (request.query ?? {}) as { limit?: string; cursor?: string };

      let limit: number;
      try {
        limit = parseLimit(query.limit);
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
      if (query.cursor !== undefined) {
        const decoded = decodeTokenCursor(query.cursor);
        if (decoded === null) {
          return sendError(reply, request, 400, "VALIDATION_ERROR", "invalid cursor");
        }
        after = decoded;
      }

      // Fetch one extra row to learn whether another page follows.
      const rows = await listTokens({ limit: limit + 1, ...(after === undefined ? {} : { after }) });
      const tokens = rows.slice(0, limit);
      const nextCursor = rows.length > limit ? encodeTokenCursor(tokens[tokens.length - 1].token) : undefined;

      reply.header("Cache-Control", "public, max-age=30");
      return { tokens, ...(nextCursor === undefined ? {} : { nextCursor }), limit };
    },
  );
}
