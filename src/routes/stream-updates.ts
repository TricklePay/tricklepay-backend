// Server-Sent Events endpoint for real-time stream updates.
// Clients can subscribe to GET /streams/:id/updates to receive a stream of
// events as the indexer applies them, removing the need to poll the detail
// endpoint for withdrawals and cancellations.

import type { ServerResponse } from "node:http";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getStream } from "../repositories/streams.js";
import { sendError } from "../lib/response.js";
import { streamEventBus, type StreamUpdateEvent } from "../event-bus.js";
import {
  DEFAULT_SSE_HEARTBEAT_INTERVAL_MS,
  DEFAULT_SSE_TIMEOUT_MS,
  MAX_SSE_CONNECTIONS,
} from "../lib/sse-limits.js";
import { toView } from "../lib/stream-view.js";
import { applyRequestIdHeader } from "../request-id-hook.js";
import {
  rateLimitedResponseSchema,
  RATE_LIMITED_RESPONSE_SCHEMA_ID,
  serverErrorResponseSchema,
  SERVER_ERROR_RESPONSE_SCHEMA_ID,
} from "../schema.js";

const MAX_UINT64 = 18446744073709551615n;

function parseStreamId(raw: string | undefined): bigint | null {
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

export interface StreamUpdateRoutesOptions {
  /** Maximum concurrent SSE connections per process. */
  maxConnections?: number;
  /** Close idle connections after this many milliseconds. */
  timeoutMs?: number;
  /** Send a keepalive comment every this many milliseconds. */
  heartbeatIntervalMs?: number;
}

let activeConnections = 0;

/** Number of currently open SSE connections. */
export function getActiveSseConnectionCount(): number {
  return activeConnections;
}

export async function streamUpdateRoutes(
  app: FastifyInstance,
  opts: StreamUpdateRoutesOptions = {},
): Promise<void> {
  const maxConnections = opts.maxConnections ?? MAX_SSE_CONNECTIONS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SSE_TIMEOUT_MS;
  const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_SSE_HEARTBEAT_INTERVAL_MS;
  // Responses owned by this registration, so closing the server can end every
  // open stream instead of waiting for its idle timeout.
  const openStreams = new Set<ServerResponse>();
  // preClose runs before Fastify calls server.close(), so ending the streams
  // here lets app.close() resolve without waiting for open SSE connections.
  app.addHook("preClose", async () => {
    for (const raw of openStreams) {
      if (raw.destroyed) continue;
      if (raw.writableEnded) {
        // The stream already ended; only the keep-alive socket is left.
        raw.destroy();
        continue;
      }
      try {
        // Finish the chunked response, then close the socket so Fastify's
        // server.close() does not wait for the keep-alive timeout.
        raw.end(() => {
          if (!raw.destroyed) raw.destroy();
        });
      } catch {
        raw.destroy();
      }
    }
    openStreams.clear();
  });
  if (!app.getSchema(RATE_LIMITED_RESPONSE_SCHEMA_ID)) app.addSchema(rateLimitedResponseSchema);
  if (!app.getSchema(SERVER_ERROR_RESPONSE_SCHEMA_ID)) app.addSchema(serverErrorResponseSchema);

  app.get(
    "/streams/:id/updates",
    {
      schema: {
        summary: "Subscribe to stream updates",
        description:
          "Server-Sent Events endpoint that emits an event each time the indexer applies a withdrawal or cancellation " +
          "to the specified stream. Each event carries the updated stream view (with real-time vested/withdrawable amounts) " +
          "and the event kind. Connections are limited, time out after 5 minutes of inactivity, and are closed gracefully on shutdown. " +
          "The client should reconnect if the connection is closed.",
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
        response: {
          200: {
            description: "Server-Sent Events stream. Each event has type 'update' and carries the stream view as JSON data.",
            content: {
              "text/event-stream": {
                schema: { type: "string" },
              },
            },
            headers: {
              "Content-Type": {
                type: "string",
                enum: ["text/event-stream"],
              },
              "Cache-Control": {
                type: "string",
                enum: ["no-cache, no-transform"],
              },
              "Connection": {
                type: "string",
                enum: ["keep-alive"],
              },
              "X-Accel-Buffering": {
                type: "string",
                enum: ["no"],
              },
            },
          },
          400: {
            type: "object",
            properties: {
              code: { type: "string" },
              error: { type: "string" },
              requestId: { type: "string" },
            },
          },
          404: {
            type: "object",
            properties: {
              code: { type: "string" },
              error: { type: "string" },
              requestId: { type: "string" },
            },
          },
          429: {
            $ref: RATE_LIMITED_RESPONSE_SCHEMA_ID,
          },
          500: {
            $ref: SERVER_ERROR_RESPONSE_SCHEMA_ID,
          },
          503: {
            type: "object",
            properties: {
              code: { type: "string" },
              error: { type: "string" },
              requestId: { type: "string" },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const streamId = parseStreamId(id);
      if (streamId === null) {
        return sendError(reply, request, 400, "VALIDATION_ERROR", "invalid stream id");
      }

      // Verify the stream exists before opening the SSE connection
      const stream = await getStream({ streamId });
      if (!stream) {
        return sendError(reply, request, 404, "NOT_FOUND", "stream not found");
      }

      // Enforce connection limit
      if (activeConnections >= maxConnections) {
        return sendError(
          reply,
          request,
          503,
          "REQUEST_ERROR",
          "server at capacity — too many active SSE connections",
        );
      }

      activeConnections += 1;
      request.log.info({ streamId: streamId.toString() }, "SSE connection opened");

      // Fastify's onSend hooks do not run for a raw streaming response, so
      // apply the headers Fastify and its plugins have stored on the reply
      // before taking ownership of the socket. This preserves request ids,
      // CORS and security headers while keeping the stream unbuffered.
      applyRequestIdHeader(request, reply);
      const responseHeaders: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(reply.getHeaders())) {
        if (value === undefined) continue;
        responseHeaders[key] = Array.isArray(value) ? value : String(value);
      }
      responseHeaders["Content-Type"] = "text/event-stream";
      responseHeaders["Cache-Control"] = "no-cache, no-transform";
      responseHeaders.Connection = "keep-alive";
      responseHeaders["X-Accel-Buffering"] = "no"; // Disable nginx buffering
      reply.hijack();
      reply.raw.writeHead(200, responseHeaders);
      reply.raw.flushHeaders();
      openStreams.add(reply.raw);

      // Send initial comment to establish the connection
      reply.raw.write(": connected\n\n");

      let timeoutHandle: NodeJS.Timeout | null = null;
      let heartbeatHandle: NodeJS.Timeout | null = null;
      let unsubscribe: (() => void) | null = null;
      let cleanedUp = false;
      let resolveDone: (() => void) | null = null;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });

      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;

        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (heartbeatHandle) clearInterval(heartbeatHandle);
        unsubscribe?.();
        unsubscribe = null;
        openStreams.delete(reply.raw);
        activeConnections -= 1;
        resolveDone?.();
        resolveDone = null;
        request.log.info({ streamId: streamId.toString() }, "SSE connection closed");
      };

      const resetTimeout = () => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        timeoutHandle = setTimeout(() => {
          request.log.info({ streamId: streamId.toString() }, "SSE connection timed out");
          reply.raw.end();
        }, timeoutMs);
      };

      // Set initial timeout
      resetTimeout();

      const onHeartbeatFailure = (err: unknown) => {
        if (cleanedUp) return;
        request.log.warn({ err, streamId: streamId.toString() }, "SSE heartbeat failed");
        cleanup();
        if (!reply.raw.destroyed) {
          reply.raw.destroy();
        }
      };

      // Send heartbeat comments to keep the connection alive. A dead or
      // unwritable socket is cleaned up here so vanished clients do not keep
      // timers and connection slots until the idle timeout fires.
      heartbeatHandle = setInterval(() => {
        if (cleanedUp) return;
        if (reply.raw.destroyed || reply.raw.writableEnded) {
          cleanup();
          return;
        }
        try {
          reply.raw.write(": heartbeat\n\n", (err) => {
            if (err) {
              onHeartbeatFailure(err);
            }
          });
        } catch (err) {
          onHeartbeatFailure(err);
        }
      }, heartbeatIntervalMs);

      // Subscribe to stream updates
      unsubscribe = streamEventBus.onStreamUpdate(streamId, (update: StreamUpdateEvent) => {
        if (cleanedUp || reply.raw.destroyed || reply.raw.writableEnded) {
          cleanup();
          return;
        }

        try {
          // The event already carries the row written by the indexer, so the
          // view is derived at send time without a database read per viewer.
          const view = toView(update.stream);
          const eventData = {
            kind: update.kind,
            stream: view,
          };

          // Send SSE event
          reply.raw.write(`event: update\n`);
          reply.raw.write(`data: ${JSON.stringify(eventData)}\n\n`, (err) => {
            if (err) {
              onHeartbeatFailure(err);
            }
          });

          // Reset timeout on each event
          resetTimeout();
        } catch (err) {
          request.log.error({ err, streamId: streamId.toString() }, "failed to send SSE event");
          cleanup();
          if (!reply.raw.destroyed) {
            reply.raw.destroy();
          }
        }
      });

      // Clean up when the client disconnects or the response ends.
      request.raw.on("close", cleanup);
      request.raw.on("error", cleanup);
      reply.raw.on("close", cleanup);
      reply.raw.on("finish", cleanup);
      if (reply.raw.destroyed || reply.raw.writableEnded) {
        cleanup();
      }

      // Keep the connection open until cleanup or disconnect resolves it.
      await done;
    },
  );
}
