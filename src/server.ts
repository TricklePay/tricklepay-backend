import { randomUUID } from "node:crypto";

import cors from "@fastify/cors";

import compress from "@fastify/compress";

import swagger from "@fastify/swagger";

import swaggerUi from "@fastify/swagger-ui";

import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
} from "fastify";

import { buildSwaggerConfig, swaggerUiConfig } from "./api-spec.js";

import {
  DEFAULT_RATE_LIMIT_MAX,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  DEFAULT_RATE_LIMIT_DETAIL_MAX,
  DEFAULT_RATE_LIMIT_DETAIL_WINDOW_MS,
  DEFAULT_RATE_LIMIT_LIST_MAX,
  DEFAULT_RATE_LIMIT_LIST_WINDOW_MS,
  DEFAULT_RATE_LIMIT_SUMMARY_MAX,
  DEFAULT_RATE_LIMIT_SUMMARY_WINDOW_MS,
  DEFAULT_RATE_LIMIT_UPDATES_MAX,
  DEFAULT_RATE_LIMIT_UPDATES_WINDOW_MS,
  DEFAULT_CONNECTION_TIMEOUT_MS,
  DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_READY_MAX_STALENESS_MS,
  DEFAULT_READINESS_RETRY_AFTER_SECONDS,
  DEFAULT_COMPRESSION_THRESHOLD_BYTES,
  defaultPublicBaseUrl,
  type Config,
} from "./config.js";

import { createRateLimiterHook } from "./rate-limiter.js";

import { errorCodeForStatus } from "./error-redaction.js";

import { ifNoneMatchMatches } from "./lib/etag.js";

import { requestSignalStorage } from "./lib/request-context.js";

import { registerErrorHandlers } from "./error-handlers.js";

import { registerHealthRoutes } from "./health-routes.js";

import { registerIndexerLagHook } from "./indexer-lag-hook.js";

import { logger } from "./logger.js";

import { registerMetricsPlugin } from "./metrics-plugin.js";

import { isTrustedProxyAddress, isAllowlistedAddress } from "./proxy.js";

import { parseQueryString } from "./query-string-parser.js";

import { REQUEST_ID_HEADER, sanitizeRequestId } from "./request-id.js";

import { registerRequestIdHook } from "./request-id-hook.js";

import { registerSharedSchemas } from "./schema-registration.js";

import { registerSecurityHeaders } from "./security-headers.js";

declare module "fastify" {
  interface FastifyInstance {
    apiRoutes: Array<{ method: string; url: string; schema?: { hide?: boolean } }>;
  }
}

// Request-id sanitisation lives in `./request-id.ts`, the echo hook in
// `./request-id-hook.ts`, error redaction in `./error-redaction.ts`, error
// handlers in `./error-handlers.ts`, shared schemas in `./schema-registration.ts`, and
// health routes in `./health-routes.ts` — all independently testable.

// Builds the Fastify instance with the shared logger, CORS, the OpenAPI
// plugin, and the routes that do not depend on external services. Route groups
// that need the database are registered by the caller during bootstrap.
//
// @fastify/swagger MUST be registered before any routes so that it can observe
// every route schema. The shared JSON Schema definitions ($id-bearing objects)
// are added to the Fastify schema store here so that routes may reference them
// with $ref and the plugin emits them as reusable OpenAPI components.
export async function buildServer(config?: Partial<Config>): Promise<FastifyInstance> {
  const trustedProxies = config?.trustedProxies ?? [];
  const rateLimitMax = config?.rateLimitMax ?? DEFAULT_RATE_LIMIT_MAX;
  const rateLimitWindowMs = config?.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
  const rateLimitAllowlist = config?.rateLimitAllowlist ?? [];
  const readinessRetryAfterSeconds =
    config?.readinessRetryAfterSeconds ?? DEFAULT_READINESS_RETRY_AFTER_SECONDS;
  const publicBaseUrl =
    config?.publicBaseUrl ??
    defaultPublicBaseUrl(config?.host ?? "0.0.0.0", config?.port ?? 3000);
  const compressionThresholdBytes =
    config?.compressionThresholdBytes ?? DEFAULT_COMPRESSION_THRESHOLD_BYTES;
  const app = Fastify({
    // Fastify types its logger as FastifyBaseLogger; the pino instance
    // satisfies that interface at runtime.
    loggerInstance: logger as FastifyBaseLogger,
    bodyLimit: config?.bodyLimit,
    connectionTimeout: config?.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS,
    keepAliveTimeout: config?.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
    requestTimeout: config?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    // Forwarded headers (X-Forwarded-For, X-Forwarded-Proto) are honored only
    // when the direct connection peer is an explicitly trusted proxy (#75).
    // Without configuration the socket address is used as-is, so a direct
    // client cannot spoof the recorded client address in logs or request
    // metadata.
    trustProxy:
      trustedProxies.length > 0
        ? (address: string) => isTrustedProxyAddress(address, trustedProxies)
        : false,
    // Derive the request id from a client-supplied header when it is safe,
    // otherwise generate one. Fastify binds the id to the per-request child
    // logger, so it lands in every structured request log line as `reqId`.
    genReqId: (req) =>
      sanitizeRequestId(req.headers[REQUEST_ID_HEADER]) ?? randomUUID(),
    routerOptions: {
      querystringParser: parseQueryString,
    },
    // Fastify's default Ajv strips properties a schema forbids with
    // `additionalProperties: false`. Turn that off so an unknown or misspelt
    // query parameter (`limt=5`) is rejected with a 400 instead of silently
    // changing paging results.
    ajv: { customOptions: { removeAdditional: false } },
  });

  app.decorate("apiRoutes", [] as Array<{ method: string; url: string; schema?: { hide?: boolean } }>);
  app.addHook("onRoute", (route) => {
    app.apiRoutes.push({ method: route.method as string, url: route.url, schema: route.schema as { hide?: boolean } | undefined });
  });

  // Echo the request id header on every response. Registered as the first
  // onRequest hook so responses sent early by the hooks below (repeated query
  // parameter 400s, rate-limit 429s) still carry the header.
  registerRequestIdHook(app);

  // Query-string hardening (#519). Fastify parses the query string while
  // routing, before any hook, so this runs after parsing but still before the
  // route handler and before any database access.
  //
  // Repeating a parameter is rejected instead of silently keeping the last
  // value, which would hide client mistakes and is a known parameter-pollution
  // footgun. The parser itself must never throw: it runs during routing, where
  // an exception bypasses Fastify's error handler and crashes the process.
  app.addHook("onRequest", async (request, reply) => {
    const rawUrl = request.raw.url ?? "";
    const queryStart = rawUrl.indexOf("?");
    const rawQuery = queryStart === -1 ? "" : rawUrl.slice(queryStart + 1);

    if (config?.queryStringLimit && rawQuery.length > config.queryStringLimit) {
      void reply.status(400).send({
        code: "VALIDATION_ERROR",
        error: "query string too long",
        requestId: request.id,
      });
      return reply;
    }

    const seen = new Set<string>();
    for (const key of new URLSearchParams(rawQuery).keys()) {
      if (seen.has(key)) {
        void reply.status(400).send({
          code: errorCodeForStatus(400),
          error: `repeated query parameter: ${key}`,
          requestId: request.id,
        });
        return reply;
      }
      seen.add(key);
    }
  });

  // Per-route-group rate limiting
  const rateLimiter = createRateLimiterHook({
    groups: {
      detail: {
        max: config?.rateLimitDetailMax ?? DEFAULT_RATE_LIMIT_DETAIL_MAX,
        windowMs: config?.rateLimitDetailWindowMs ?? DEFAULT_RATE_LIMIT_DETAIL_WINDOW_MS,
      },
      list: {
        max: config?.rateLimitListMax ?? DEFAULT_RATE_LIMIT_LIST_MAX,
        windowMs: config?.rateLimitListWindowMs ?? DEFAULT_RATE_LIMIT_LIST_WINDOW_MS,
      },
      summary: {
        max: config?.rateLimitSummaryMax ?? DEFAULT_RATE_LIMIT_SUMMARY_MAX,
        windowMs: config?.rateLimitSummaryWindowMs ?? DEFAULT_RATE_LIMIT_SUMMARY_WINDOW_MS,
      },
      updates: {
        max: config?.rateLimitUpdatesMax ?? DEFAULT_RATE_LIMIT_UPDATES_MAX,
        windowMs: config?.rateLimitUpdatesWindowMs ?? DEFAULT_RATE_LIMIT_UPDATES_WINDOW_MS,
      },
      default: {
        max: config?.rateLimitMax ?? DEFAULT_RATE_LIMIT_MAX,
        windowMs: config?.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
      },
    },
    maxTrackedClients: config?.maxTrackedRateLimitClients ?? 10_000,
    allowlist: rateLimitAllowlist,
    ipv6PrefixLength: config?.rateLimitIpv6Prefix,
  });
  app.addHook("onRequest", rateLimiter);

  // Single request timeout mechanism that cancels the handler (#675).
  // When requestTimeoutMs is configured, an onRequest hook sets a timer and binds
  // an AbortController across the request lifecycle via AsyncLocalStorage (requestSignalStorage).
  // If the timeout expires before a reply is sent:
  // 1. The AbortController aborts, signalling cooperative cancellation.
  // 2. A 408 response is sent.
  // 3. Database queries wrapped by withQueryTimeout stop waiting immediately.
  // 4. The handler terminates without sending a duplicate reply or logging an error.
  const timeoutMs = config?.requestTimeoutMs;
  if (timeoutMs && timeoutMs > 0) {
    app.addHook("onRequest", (request, reply, done) => {
      const ac = new AbortController();
      (request as any).abortController = ac;

      const originalSend = reply.send.bind(reply);
      reply.send = function (payload?: any) {
        if (this.sent && (ac.signal.aborted || (this.request.raw as any).destroyed)) {
          return this;
        }
        return originalSend(payload);
      };

      const timer = setTimeout(() => {
        if (!reply.sent) {
          ac.abort(new Error("request timeout"));
          void reply.status(408).send({
            code: errorCodeForStatus(408),
            error: "request timeout",
            requestId: request.id,
          });
        }
      }, timeoutMs);

      const cleanup = () => clearTimeout(timer);
      void reply.raw.on("finish", cleanup);
      void reply.raw.on("close", cleanup);

      requestSignalStorage.run(ac.signal, () => done());
    });
  } else {
    app.addHook("onRequest", (request, reply, done) => {
      const ac = new AbortController();
      (request as any).abortController = ac;
      requestSignalStorage.run(ac.signal, () => done());
    });
  }

  // Add X-Indexer-Lag-Ledgers header to read responses.
  registerIndexerLagHook(app, {
    stalenessThresholdMs: config?.readyMaxStalenessMs ?? DEFAULT_READY_MAX_STALENESS_MS,
  });

  // Record every response against the Prometheus counters and histograms.
  await registerMetricsPlugin(app);

  // Attach structured error codes, redacted messages, and request ids to
  // every error response.
  registerErrorHandlers(app);

  let configuredCorsOrigin = config?.corsOrigin;
  let corsDisabled = false;
  if (
    (config === undefined || !Object.prototype.hasOwnProperty.call(config, "corsOrigin")) &&
    Object.prototype.hasOwnProperty.call(process.env, "CORS_ORIGIN")
  ) {
    const rawCorsOrigin = process.env.CORS_ORIGIN ?? "";
    if (rawCorsOrigin.trim() === "") {
      corsDisabled = true;
    } else {
      configuredCorsOrigin = rawCorsOrigin.trim();
    }
  }
  const corsOrigin = corsDisabled
    ? false
    : configuredCorsOrigin === undefined
      ? true
      : (origin: string | undefined, cb: (err: Error | null, allow: boolean) => void) => {
          cb(null, !origin || origin === configuredCorsOrigin);
        };

  // The web client fetches this API from the browser, so it is always a
  // cross-origin caller once the two run on separate ports or hosts. The data
  // served here is public and read-only, so any origin is reflected by
  // default; set CORS_ORIGIN to pin deployments to a known frontend. Blank
  // values are treated as unset by loadConfig. Not awaited because Fastify
  // defers plugin loading until ready/listen, which keeps this builder
  // synchronous for its callers.
  void app.register(cors, {
    origin: corsOrigin,
    allowedHeaders: ["*"],
    exposedHeaders: [
      "ETag",
      "Retry-After",
      "X-Request-Id",
      "Link",
      "X-Total-Count",
      "X-Indexer-Lag-Ledgers",
      "X-Data-Stale",
      "X-Next-Cursor",
    ],
  });

  // Responses vary by Accept-Encoding whenever compression may apply, and a
  // matching If-None-Match validator short-circuits to 304 before the body is
  // compressed. Doing this before the compress onSend hook keeps the ETag and
  // conditional semantics identical across gzip, brotli and identity.
  app.addHook("onSend", async (request, reply, payload) => {
    const varyHeader = reply.getHeader("vary");
    const varyValues = (Array.isArray(varyHeader) ? varyHeader : String(varyHeader ?? "").split(","))
      .map((value) => String(value).trim())
      .filter(Boolean);
    if (!varyValues.some((value) => value.toLowerCase() === "accept-encoding")) {
      varyValues.push("Accept-Encoding");
    }
    reply.header("Vary", varyValues.join(", "));

    if (
      (request.method === "GET" || request.method === "HEAD") &&
      reply.statusCode === 200
    ) {
      const etag = reply.getHeader("etag");
      if (
        typeof etag === "string" &&
        ifNoneMatchMatches(request.headers["if-none-match"], etag)
      ) {
        reply.code(304);
        reply.removeHeader("content-length");
        return "";
      }
    }
    return payload;
  });

  // Compress responses at or above the configured threshold when the client
  // advertises gzip or brotli support. Large list responses are repetitive
  // JSON, so this cuts transfer size; smaller responses and clients that do
  // not opt in are served uncompressed. Registered before the routes so the
  // onSend hook applies to every response.
  void app.register(compress, {
    global: true,
    threshold: compressionThresholdBytes,
  });

  // Hardening headers on every response, including the docs and error handlers
  // (#520). Registered before the routes so no route can miss them.
  await registerSecurityHeaders(app);

  // Register shared schemas so routes can reference them with { $ref: "$id" }.
  // @fastify/swagger will emit them as named components in the spec.
  registerSharedSchemas(app);

  // Generate the OpenAPI 3.0 spec from route schemas automatically.
  await app.register(swagger, buildSwaggerConfig(publicBaseUrl));

  // Serve the interactive Swagger UI at /docs and the raw spec at /docs/json
  // and /docs/yaml (these paths are the @fastify/swagger-ui defaults).
  //
  // ENABLE_DOCS_UI=false (#521) removes the UI plugin entirely — the HTML page
  // and its static assets — while the machine-readable document stays at the
  // same paths, generated on demand from the route schemas. `hide: true` keeps
  // the two helper routes out of the document itself.
  if (config?.enableDocsUi ?? true) {
    await app.register(swaggerUi, swaggerUiConfig);
  } else {
    app.get("/docs/json", { schema: { hide: true } }, async (_request, reply) => {
      return reply
        .type("application/json; charset=utf-8")
        .send(app.swagger());
    });

    app.get("/docs/yaml", { schema: { hide: true } }, async (_request, reply) => {
      return reply
        .type("application/yaml; charset=utf-8")
        .send(app.swagger({ yaml: true }));
    });
  }

  // Liveness and readiness probes.
  registerHealthRoutes(
    app,
    readinessRetryAfterSeconds,
    config?.readyMaxStalenessMs ?? DEFAULT_READY_MAX_STALENESS_MS,
  );

  return app;
}
