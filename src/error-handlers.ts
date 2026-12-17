// ---------------------------------------------------------------------------
// Error handlers (#240).
//
// The global error handler and the not-found handler are registered here.
// Both attach the request id to the response body so a client-reported error
// can be matched to its log lines. Error messages are redacted before they
// leave the server (#74).
// ---------------------------------------------------------------------------

import type { FastifyError, FastifyInstance } from "fastify";

import { QueryTimeoutError } from "./db.js";
import { errorCodeForStatus, redactErrorMessage, type ApiErrorCode } from "./error-redaction.js";
import { sendError } from "./lib/response.js";

const DB_UNAVAILABLE_RETRY_AFTER_SECONDS = "30";
const GENERIC_SERVER_ERROR_MESSAGE = "internal server error";
const DB_UNAVAILABLE_PATTERN =
  /Can't reach database server|P1001|ECONNREFUSED.*5432|connect ECONNREFUSED/i;

function isDatabaseUnavailableError(err: unknown): boolean {
  if (err instanceof QueryTimeoutError) {
    return true;
  }
  if (typeof err === "object" && err !== null && "message" in err) {
    const message = (err as { message?: unknown }).message;
    return typeof message === "string" && DB_UNAVAILABLE_PATTERN.test(message);
  }
  return false;
}

function resolveStatusCode(err: FastifyError): number {
  if (typeof err.statusCode === "number" && Number.isInteger(err.statusCode) && err.statusCode >= 400) {
    return err.statusCode;
  }
  return 500;
}

const API_ERROR_CODES: ReadonlySet<string> = new Set<ApiErrorCode>([
  "VALIDATION_ERROR",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "RATE_LIMITED",
  "SERVICE_UNAVAILABLE",
  "REQUEST_ERROR",
  "INTERNAL_SERVER_ERROR",
]);

function resolveErrorCode(err: FastifyError, statusCode: number): ApiErrorCode {
  if (typeof err.code === "string" && API_ERROR_CODES.has(err.code)) {
    return err.code as ApiErrorCode;
  }
  return errorCodeForStatus(statusCode);
}

/**
 * Registers the global error handler and the not-found handler on `app`.
 * Both handlers attach `requestId`, a stable `code`, and a redacted `error`
 * message to every failure response.
 */
export function registerErrorHandlers(app: FastifyInstance): void {
  // Attach the request id to error bodies so an error a client saw can be
  // traced to its log lines. Status codes are preserved and each failure
  // carries a stable machine-readable code (#73). Outgoing messages are
  // redacted so connection strings, SQL fragments, or stack traces never
  // reach the client (#74); the original error is logged server-side with
  // the request id for diagnosis.
  app.setErrorHandler((err: FastifyError, request, reply) => {
    if (reply.sent) {
      return;
    }

    if (isDatabaseUnavailableError(err)) {
      request.log.error({ err, requestId: request.id }, "database unavailable");
      reply.header("Retry-After", DB_UNAVAILABLE_RETRY_AFTER_SECONDS);
      sendError(
        reply,
        request,
        503,
        "SERVICE_UNAVAILABLE",
        GENERIC_SERVER_ERROR_MESSAGE,
      );
      return;
    }

    const statusCode = resolveStatusCode(err);
    const code = resolveErrorCode(err, statusCode);

    if (statusCode >= 500) {
      request.log.error({ err, requestId: request.id }, "request failed");
      sendError(reply, request, statusCode, code, GENERIC_SERVER_ERROR_MESSAGE);
      return;
    }

    const rawMessage = typeof err.message === "string" ? err.message : "";
    const safeMessage =
      rawMessage.trim().length > 0
        ? redactErrorMessage(rawMessage)
        : GENERIC_SERVER_ERROR_MESSAGE;

    sendError(reply, request, statusCode, code, safeMessage);
  });

  // Unmatched routes bypass the error handler, so they get their own handler
  // with the request id attached like every other error response.
  app.setNotFoundHandler((request, reply) => {
    if (reply.sent) {
      return;
    }
    const safeUrl = redactErrorMessage(request.url);
    sendError(
      reply,
      request,
      404,
      errorCodeForStatus(404),
      `Route ${request.method} ${safeUrl} not found`,
    );
  });
}
