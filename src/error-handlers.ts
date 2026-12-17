// ---------------------------------------------------------------------------
// Error handlers (#240).
//
// The global error handler and the not-found handler are registered here.
// Both attach the request id to the response body so a client-reported error
// can be matched to its log lines. Error messages are redacted before they
// leave the server (#74).
// ---------------------------------------------------------------------------

import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { QueryTimeoutError } from "./db.js";
import { errorCodeForStatus, redactErrorMessage } from "./error-redaction.js";
import { sendError } from "./lib/response.js";
import { REQUEST_ID_HEADER } from "./request-id.js";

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

function resolveErrorCode(err: FastifyError, statusCode: number): string {
  if (typeof err.code === "string" && err.code.trim().length > 0) {
    return err.code;
  }
  return errorCodeForStatus(statusCode);
}

function sendErrorResponse(
  request: FastifyRequest,
  reply: FastifyReply,
  statusCode: number,
  code: string,
  error: string,
): void {
  if (request.id) {
    void reply.header(REQUEST_ID_HEADER, request.id);
  }
  void reply.status(statusCode).send({
    code,
    error,
    requestId: request.id,
  });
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
      void reply.header("Retry-After", DB_UNAVAILABLE_RETRY_AFTER_SECONDS);
      sendErrorResponse(
        request,
        reply,
        503,
        "SERVICE_UNAVAILABLE",
        GENERIC_SERVER_ERROR_MESSAGE,
      );

    const isDatabaseError =
      err instanceof QueryTimeoutError ||
      (typeof err.message === "string" &&
        /Can't reach database server|P1001|ECONNREFUSED.*5432|connect ECONNREFUSED/i.test(
          err.message,
        ));

    if (isDatabaseError) {
      request.log.error({ err }, "database unavailable");
      void reply.header("Retry-After", "30");
      sendError(reply, request, 503, "SERVICE_UNAVAILABLE", "internal server error");

      return;
    }

    const statusCode = resolveStatusCode(err);
    const code = resolveErrorCode(err, statusCode);

    if (statusCode >= 500) {
      request.log.error({ err, requestId: request.id }, "request failed");
      sendErrorResponse(request, reply, statusCode, code, GENERIC_SERVER_ERROR_MESSAGE);
      return;
    }


    const safeMessage =
      typeof err.message === "string" && err.message.trim().length > 0
        ? redactErrorMessage(err.message)
        : GENERIC_SERVER_ERROR_MESSAGE;

    sendErrorResponse(request, reply, statusCode, code, safeMessage);

    const message =
      statusCode >= 500
        ? "internal server error"
        : redactErrorMessage(err.message);
    sendError(reply, request, statusCode, errorCodeForStatus(statusCode), message);

  });

  // Unmatched routes bypass the error handler, so they get their own handler
  // with the request id attached like every other error response.
  app.setNotFoundHandler((request, reply) => {

    if (reply.sent) {
      return;
    }
    const safeUrl = redactErrorMessage(request.url);
    sendErrorResponse(
      request,
      reply,
      404,
      errorCodeForStatus(404),
      `Route ${request.method} ${safeUrl} not found`,

    sendError(
      reply,
      request,
      404,
      errorCodeForStatus(404),
      `Route ${request.method} ${request.url} not found`,

    );
  });
}