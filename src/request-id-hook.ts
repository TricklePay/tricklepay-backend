// ---------------------------------------------------------------------------
// Request-id hook (#240).
//
// Echoes the per-request id on every response so clients can quote it back.
// The header is set in `onSend`, which runs for every reply — route handlers,
// the error and not-found handlers, and replies sent early by other hooks
// (rate limiting, query-string hardening, timeouts) — so it does not depend
// on the order in which hooks are registered (#712).
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { REQUEST_ID_HEADER } from "./request-id.js";

export function resolveRequestId(requestId: unknown): string | null {
  if (typeof requestId !== "string") {
    return null;
  }
  const trimmed = requestId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Registers the `onSend` hook that sets the `x-request-id` response header
 * on every reply when a non-empty request ID is present.
 */
export function applyRequestIdHeader(request: FastifyRequest, reply: FastifyReply): void {
  const requestId = resolveRequestId(request.id);
  if (requestId && !reply.hasHeader(REQUEST_ID_HEADER)) {
    reply.header(REQUEST_ID_HEADER, requestId);
  }
}

export function registerRequestIdHook(app: FastifyInstance): void {
  app.addHook("onSend", async (request, reply, payload) => {
    applyRequestIdHeader(request, reply);
    return payload;
  });
}