// ---------------------------------------------------------------------------
// Error redaction (#239).
//
// Raw RPC or database errors can carry connection strings, SQL fragments, or
// stack traces that must never reach a client. Outgoing messages are stripped
// of credential-bearing URLs and sensitive tokens, and collapsed to their
// first line; the original error is preserved in the structured request log
// together with the request id for diagnosis.
//
// Structured error codes (#73): every API failure carries a stable,
// machine-readable `code` alongside the existing message and status, so
// clients can branch on the category without parsing human-readable text.
//
// Moving these transformations here makes each one easy to find, test, and
// reason about independently of server wiring.
// ---------------------------------------------------------------------------

/** Matches URLs with an authority that can embed credentials, e.g. postgres://user:pass@host/db */
const CREDENTIAL_URL_PATTERN = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@[^\s]+/g;

/** Matches common Bearer/token/key assignments in error strings. */
const SENSITIVE_ASSIGNMENT_PATTERN =
  /\b(?:bearer\s+[A-Za-z0-9._~+/-]+=*|api[_-]?key|secret|token|password|passwd|private[_-]?key)\s*[:=]\s*["']?[^\s,;]+/gi;

const REDACTED_PLACEHOLDER = "[redacted]";

/**
 * Strips credential-bearing URLs and inline secrets from an error message, and
 * collapses multi-line messages (stack traces) to their first line so that
 * sensitive data never reaches API clients.
 */
export function redactErrorMessage(message: string): string {
  if (typeof message !== "string" || message.length === 0) {
    return "";
  }

  // Keep only the first line so stack traces and multi-line driver errors are
  // never echoed back to clients.
  const firstLine = message.split(/\r?\n/)[0]?.trim() ?? "";
  if (firstLine.length === 0) {
    return "";
  }

  CREDENTIAL_URL_PATTERN.lastIndex = 0;
  SENSITIVE_ASSIGNMENT_PATTERN.lastIndex = 0;

  return firstLine
    .replace(CREDENTIAL_URL_PATTERN, REDACTED_PLACEHOLDER)
    .replace(SENSITIVE_ASSIGNMENT_PATTERN, (match) => {
      const separatorIndex = match.search(/[:=]/);
      if (separatorIndex === -1) {
        return REDACTED_PLACEHOLDER;
      }
      return `${match.slice(0, separatorIndex + 1)}${REDACTED_PLACEHOLDER}`;
    });
}

// ---------------------------------------------------------------------------
// Structured error codes (#73).
// ---------------------------------------------------------------------------

export type ApiErrorCode =
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "SERVICE_UNAVAILABLE"
  | "REQUEST_ERROR"
  | "INTERNAL_SERVER_ERROR"
  | "SERVICE_UNAVAILABLE";

const STATUS_ERROR_CODES: Readonly<Record<number, ApiErrorCode>> = {
  400: "VALIDATION_ERROR",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  429: "RATE_LIMITED",
  503: "SERVICE_UNAVAILABLE",
};

/**
 * Maps an HTTP status code to a stable, machine-readable error code string
 * that is included in every API error response body.
 */
export function errorCodeForStatus(statusCode: number): ApiErrorCode {
  if (Number.isInteger(statusCode) && statusCode in STATUS_ERROR_CODES) {
    return STATUS_ERROR_CODES[statusCode];
  }
  if (statusCode >= 500) {
    return "INTERNAL_SERVER_ERROR";
  }
  return "REQUEST_ERROR";
}