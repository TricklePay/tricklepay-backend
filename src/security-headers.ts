import helmet from "@fastify/helmet";

import type { FastifyInstance } from "fastify";

// ---------------------------------------------------------------------------
// Security headers (#520, #676, #746).
//
// This is a JSON API, but the interactive docs at /docs are served from the
// same origin, so the policy has to be strict for API responses while still
// letting Swagger UI load its own assets: its scripts and stylesheets are
// external files under /docs/static and it styles the page with inline style
// attributes, hence 'self' for scripts, 'self' and 'unsafe-inline' for styles,
// and 'self' and data: for fonts. External https: sources are not permitted.
//
// `upgrade-insecure-requests` is deliberately not set: the docs must keep
// working when the API is reached over plain HTTP in local development or
// through a TLS-terminating proxy. HSTS still applies when the request is
// actually served over HTTPS.
//
// Helmet 8 no longer manages Permissions-Policy, so that header is set with a
// direct onRequest hook below instead of a helmet option.
// ---------------------------------------------------------------------------

const PERMISSIONS_POLICY_DIRECTIVES = [
  "camera=()",
  "microphone=()",
  "geolocation=()",
  "payment=()",
  "push=()",
  "sync-xhr=()",
  "gpu=()",
  "usb=()",
  "magnetometer=()",
  "gyroscope=()",
  "accelerometer=()",
] as const;

export const DEFAULT_PERMISSIONS_POLICY = PERMISSIONS_POLICY_DIRECTIVES.join(", ");
export const PERMISSIONS_POLICY_HEADER = "Permissions-Policy";

export interface SecurityHeadersOptions {
  /** Overrides `Permissions-Policy` when provided; defaults to denying unused browser features. */
  permissionsPolicy?: string;
}

/**
 * Registers the hardening headers on every response:
 *
 * - `X-Content-Type-Options: nosniff`, so an error body is never sniffed as HTML
 * - a restrictive `Content-Security-Policy`, including for the docs page
 * - `Referrer-Policy: no-referrer`
 * - `Permissions-Policy` denying powerful features the docs UI does not use
 *
 * Call during server construction, before the routes are registered, so the
 * hooks cover the docs and the error handlers too.
 */
export async function registerSecurityHeaders(
  app: FastifyInstance,
  options: SecurityHeadersOptions = {},
): Promise<void> {
  const permissionsPolicy = options.permissionsPolicy ?? DEFAULT_PERMISSIONS_POLICY;

  app.addHook("onRequest", async (_request, reply) => {
    if (!reply.hasHeader(PERMISSIONS_POLICY_HEADER)) {
      reply.header(PERMISSIONS_POLICY_HEADER, permissionsPolicy);
    }
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", "data:"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        imgSrc: ["'self'", "data:"],
        objectSrc: ["'none'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        // helmet merges this with its defaults; null removes the default
        // directive for the reason described above.
        upgradeInsecureRequests: null,
      },
    },
    // The API is deliberately callable cross-origin (see CORS in server.ts), so
    // the same-origin default would contradict that policy for consumers that
    // do not use CORS.
    crossOriginResourcePolicy: { policy: "cross-origin" },
    referrerPolicy: { policy: "no-referrer" },
  });
}