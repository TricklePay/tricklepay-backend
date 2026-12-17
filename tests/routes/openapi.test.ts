import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import { registerHealthRoutes } from "../../src/health-routes.js";
import { rootRoutes } from "../../src/routes/root.js";
import { statusRoutes } from "../../src/routes/status.js";
import { streamRoutes } from "../../src/routes/streams.js";
import { streamUpdateRoutes } from "../../src/routes/stream-updates.js";
import { buildServer } from "../../src/server.js";

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

type OpenApiPaths = Record<string, Record<string, any>>;

interface RegisteredRoute {
  method: string;
  path: string;
  schema?: Record<string, unknown>;
}

async function buildSpecApp(extraRoutes?: (app: FastifyInstance) => void | Promise<void>) {
  const app = await buildServer();
  const registerApi = async (instance: FastifyInstance) => {
    await instance.register(rootRoutes({ network: "testnet", contractId: "C123" } as any));
    await instance.register(streamRoutes);
    await instance.register(streamUpdateRoutes);
    await instance.register(statusRoutes);
  };

  await app.register(
    async (v1Instance) => {
      await registerApi(v1Instance);
      registerHealthRoutes(v1Instance);
    },
    { prefix: "/v1" },
  );
  await registerApi(app);
  await extraRoutes?.(app);
  await app.ready();

  const response = await app.inject({ method: "GET", url: "/docs/json" });
  expect(response.statusCode).toBe(200);

  return {
    app,
    spec: response.json() as Record<string, unknown>,
  };
}

async function getSpec() {
  const { app, spec } = await buildSpecApp();
  await app.close();
  return spec;
}

function toOpenApiPath(fastifyPath: string): string {
  const openApiPath = fastifyPath.replace(/:([a-zA-Z0-9_]+)/g, "{$1}");
  // Fastify registers the prefixed root as /v1 while swagger emits /v1/.
  return openApiPath === "/v1" ? "/v1/" : openApiPath;
}

function toFastifyPath(openApiPath: string): string {
  return openApiPath.replace(/\{([^}]+)\}/g, ":$1");
}

function pairedPath(path: string): string {
  if (path === "/") return "/v1/";
  if (path === "/v1/" || path === "/v1") return "/";
  if (path.startsWith("/v1/")) return path.slice(3);
  return `/v1${path}`;
}

function registeredRoutes(app: FastifyInstance): RegisteredRoute[] {
  const routes = new Map<string, RegisteredRoute>();
  for (const route of app.apiRoutes) {
    if (route.method === "HEAD" || route.url.startsWith("/docs")) continue;
    if (route.schema?.hide) continue;
    const path = toOpenApiPath(route.url);
    routes.set(`${route.method.toLowerCase()} ${path}`, {
      method: route.method.toLowerCase(),
      path,
      schema: route.schema as Record<string, unknown> | undefined,
    });
  }
  return [...routes.values()];
}

function findUndocumentedRoutes(
  routes: RegisteredRoute[],
  spec: Record<string, unknown>,
): string[] {
  const paths = spec.paths as OpenApiPaths;
  const undocumented: string[] = [];

  for (const route of routes) {
    const schema = route.schema as { response?: Record<string, unknown> } | undefined;
    const operation = paths[route.path]?.[route.method];
    const operationResponses = operation?.responses as Record<string, unknown> | undefined;
    const hasDocumentedResponse =
      schema?.response !== undefined &&
      Object.keys(schema.response).length > 0 &&
      operationResponses !== undefined &&
      Object.keys(operationResponses).some((status) => /^[1-5]\d\d$/.test(status));

    if (!hasDocumentedResponse) {
      undocumented.push(`${route.method.toUpperCase()} ${route.path}`);
    }
  }

  return undocumented;
}

describe("GET /docs/json (OpenAPI spec)", () => {
  it("responds with 200 and application/json content-type", async () => {
    const app = await buildServer();
    await app.register(streamRoutes);
    await app.register(statusRoutes);
    await app.ready();

    const response = await app.inject({ method: "GET", url: "/docs/json" });
    await app.close();

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/json");
  });

  it("declares openapi 3.0.x", async () => {
    const spec = await getSpec();
    expect((spec.openapi as string)).toMatch(/^3\.0\./);
  });

  it("includes info title and version", async () => {
    const spec = await getSpec();
    const info = spec.info as { title: string; version: string };
    expect(info.title).toBe("TricklePay API");
    expect(info.version).toBeTruthy();
  });

  it("includes a contact entry so readers can reach the maintainers", async () => {
    const spec = await getSpec();
    const info = spec.info as { contact?: Record<string, unknown> };
    expect(info.contact).toBeDefined();
    expect(info.contact).toHaveProperty("name");
    expect(info.contact).toHaveProperty("url");
  });

  it("includes a servers entry built from configuration", async () => {
    const app = await buildServer({ publicBaseUrl: "https://api.tricklepay.example" });
    await app.register(streamRoutes);
    await app.register(statusRoutes);
    await app.ready();

    const response = await app.inject({ method: "GET", url: "/docs/json" });
    await app.close();

    const spec = response.json() as { servers?: Array<{ url: string }> };
    expect(spec.servers).toBeDefined();
    expect(spec.servers?.length).toBeGreaterThan(0);
    expect(spec.servers?.[0]?.url).toBe("https://api.tricklepay.example");
  });

  it("defaults the server URL to the configured host and port", async () => {
    const app = await buildServer({ host: "0.0.0.0", port: 4321 });
    await app.register(streamRoutes);
    await app.register(statusRoutes);
    await app.ready();

    const response = await app.inject({ method: "GET", url: "/docs/json" });
    await app.close();

    const spec = response.json() as { servers?: Array<{ url: string }> };
    expect(spec.servers?.[0]?.url).toBe("http://localhost:4321");
  });

  it("documents the GET /streams path", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, unknown>;
    expect(paths).toHaveProperty("/streams");
    expect((paths["/streams"] as Record<string, unknown>)).toHaveProperty("get");
  });

  it("documents the GET /streams/:id path", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, unknown>;
    expect(paths).toHaveProperty("/streams/{id}");
  });

  it("documents the ids query filter and its limit", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, {
      get: { parameters: { name: string; in: string; schema: { type: string }; description?: string }[] };
    }>;
    const ids = paths["/streams"].get.parameters.find((parameter) => parameter.name === "ids");
    expect(ids).toMatchObject({ name: "ids", in: "query", schema: { type: "string" } });
    expect(ids?.description).toContain("100");
    expect(ids?.description).toContain("Unknown ids are omitted");
  });

  it("documents the GET /streams/summary path", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, unknown>;
    expect(paths).toHaveProperty("/streams/summary");
    expect((paths["/streams/summary"] as Record<string, unknown>)).toHaveProperty("get");
  });

  it("documents the GET /tokens path", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, unknown>;
    expect(paths).toHaveProperty("/tokens");
    expect((paths["/tokens"] as Record<string, unknown>)).toHaveProperty("get");
  });

  it("documents the GET /accounts/:address/summary path", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, unknown>;
    expect(paths).toHaveProperty("/accounts/{address}/summary");
    expect((paths["/accounts/{address}/summary"] as Record<string, unknown>)).toHaveProperty("get");
  });

  it("documents the GET /status path", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, unknown>;
    expect(paths).toHaveProperty("/status");
  });

  it("documents the configured start ledger in the status response schema", async () => {
    const spec = await getSpec();
    const schemas = (
      spec.components as { schemas?: Record<string, unknown> }
    )?.schemas ?? {};
    const indexerStatus = schemas["IndexerStatus"] as {
      properties?: Record<string, unknown>;
    };
    const indexer = indexerStatus.properties?.indexer as {
      properties?: Record<string, unknown>;
      required?: string[];
    };

    expect(indexer.properties).toHaveProperty("startLedger");
    expect(indexer.required).toContain("startLedger");
  });

  it("documents the GET /health path", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, unknown>;
    expect(paths).toHaveProperty("/health");
  });

  it("exports StreamView as a reusable component schema", async () => {
    const spec = await getSpec();
    const schemas = (
      spec.components as { schemas?: Record<string, unknown> }
    )?.schemas ?? {};
    expect(schemas).toHaveProperty("StreamView");
  });

  it("StreamView includes the fields that the frontend was missing", async () => {
    const spec = await getSpec();
    const schemas = (
      spec.components as { schemas?: Record<string, unknown> }
    )?.schemas ?? {};
    const streamView = schemas["StreamView"] as {
      properties?: Record<string, unknown>;
    };
    expect(streamView?.properties).toHaveProperty("locked");
    expect(streamView?.properties).toHaveProperty("progress");
    expect(streamView?.properties).toHaveProperty("vested");
    expect(streamView?.properties).toHaveProperty("withdrawable");
  });

  it("StreamListResponse includes pagination fields total, limit, offset", async () => {
    const spec = await getSpec();
    const schemas = (
      spec.components as { schemas?: Record<string, unknown> }
    )?.schemas ?? {};
    const listSchema = schemas["StreamListResponse"] as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(listSchema?.properties).toHaveProperty("total");
    expect(listSchema?.properties).toHaveProperty("limit");
    expect(listSchema?.properties).toHaveProperty("offset");
    expect(listSchema?.properties).toHaveProperty("streams");
  });

  it("StreamListResponse exposes nextCursor for opaque cursor pagination", async () => {
    const spec = await getSpec();
    const schemas = (
      spec.components as { schemas?: Record<string, unknown> }
    )?.schemas ?? {};
    const listSchema = schemas["StreamListResponse"] as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(listSchema?.properties).toHaveProperty("nextCursor");
    expect(listSchema?.required).not.toContain("nextCursor");
  });

  it("StreamListResponse.total is optional so both response variants are valid", async () => {
    const spec = await getSpec();
    const schemas = (
      spec.components as { schemas?: Record<string, unknown> }
    )?.schemas ?? {};
    const listSchema = schemas["StreamListResponse"] as { required?: string[] };
    expect(listSchema?.required).not.toContain("total");
  });

  it("documents the includeTotal query parameter on GET /streams", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, Record<string, unknown>>;
    const params = (paths["/streams"]?.get as { parameters?: Array<Record<string, unknown>> })
      ?.parameters ?? [];
    const names = params.map((p) => p.name);
    expect(names).toContain("includeTotal");
    expect(names).toContain("offset");
  });

  it("documents the cancelled query parameter on GET /streams", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, Record<string, unknown>>;
    const params = (paths["/streams"]?.get as { parameters?: Array<Record<string, unknown>> })
      ?.parameters ?? [];
    const cancelledParam = params.find((p) => p.name === "cancelled");
    expect(cancelledParam).toBeDefined();
    expect((cancelledParam as { schema?: { enum?: string[] } })?.schema?.enum).toEqual(
      expect.arrayContaining(["true", "false"]),
    );
  });

  it("documents the cursor query parameter on GET /streams", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, Record<string, unknown>>;
    const params = (paths["/streams"]?.get as { parameters?: Array<Record<string, unknown>> })
      ?.parameters ?? [];
    const cursorParam = params.find((p) => p.name === "cursor");
    expect(cursorParam).toBeDefined();
    expect((cursorParam as { description?: string })?.description).toMatch(/cursor|opaque/i);
  });

  it("exports StreamSummaryResponse as a reusable component schema", async () => {
    const spec = await getSpec();
    const schemas = (
      spec.components as { schemas?: Record<string, unknown> }
    )?.schemas ?? {};
    expect(schemas).toHaveProperty("StreamSummaryResponse");
    const summary = schemas["StreamSummaryResponse"] as {
      properties?: Record<string, unknown>;
    };
    for (const status of ["pending", "streaming", "completed", "cancelled"]) {
      expect(summary?.properties).toHaveProperty(status);
    }
  });

  it("exports IndexerStatus as a reusable component schema", async () => {
    const spec = await getSpec();
    const schemas = (
      spec.components as { schemas?: Record<string, unknown> }
    )?.schemas ?? {};
    expect(schemas).toHaveProperty("IndexerStatus");
  });

  it("exports ApiError as a reusable component schema", async () => {
    const spec = await getSpec();
    const schemas = (
      spec.components as { schemas?: Record<string, unknown> }
    )?.schemas ?? {};
    expect(schemas).toHaveProperty("ApiError");
  });

  it("GET /streams/:id declares 404 response", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, Record<string, unknown>>;
    const getById = paths["/streams/{id}"]?.get as {
      responses?: Record<string, unknown>;
    };
    expect(getById?.responses).toHaveProperty("404");
  });

  it("declares 429 response on all routes", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, Record<string, unknown>>;
    const routesWithResponses = [
      "/streams",
      "/streams/summary",
      "/tokens",
      "/streams/{id}",
      "/streams/{id}/events",
      "/streams/{id}/schedule",
      "/accounts/{address}/summary",
      "/",
      "/status",
      "/health",
      "/ready",
      "/streams/{id}/updates",
    ];
    for (const path of routesWithResponses) {
      const route = paths[path] as Record<string, unknown> | undefined;
      if (route) {
        for (const method of ["get", "post"] as const) {
          const operation = route[method] as { responses?: Record<string, unknown> } | undefined;
          if (operation?.responses) {
            const response429 = (operation.responses as Record<string, any>)["429"];
            expect(response429).toBeDefined();
            expect(JSON.stringify(response429)).toContain("RateLimitedResponse");
          }
        }
      }
    }
  });

  it("declares 500 response on all routes", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, Record<string, unknown>>;
    const routesWithResponses = [
      "/streams",
      "/streams/summary",
      "/tokens",
      "/streams/{id}",
      "/streams/{id}/events",
      "/streams/{id}/schedule",
      "/accounts/{address}/summary",
      "/",
      "/status",
      "/health",
      "/ready",
      "/streams/{id}/updates",
    ];
    for (const path of routesWithResponses) {
      const route = paths[path] as Record<string, unknown> | undefined;
      if (route) {
        for (const method of ["get", "post"] as const) {
          const operation = route[method] as { responses?: Record<string, unknown> } | undefined;
          if (operation?.responses) {
            const response500 = (operation.responses as Record<string, any>)["500"];
            expect(response500).toBeDefined();
            expect(JSON.stringify(response500)).toContain("ServerErrorResponse");
          }
        }
      }
    }
  });

  it("documents Retry-After on the shared 429 response", async () => {
    const spec = await getSpec();
    const schemas =
      (spec.components as { schemas?: Record<string, unknown> } | undefined)?.schemas ?? {};
    const rateLimited = JSON.stringify(schemas.RateLimitedResponse ?? {});

    expect(rateLimited).toContain("Retry-After");
    expect(rateLimited).toContain("seconds");
  });

  it("documents both legacy errors and RFC 9457 problem details", async () => {
    const spec = await getSpec();
    const schemas =
      (spec.components as { schemas?: Record<string, unknown> } | undefined)?.schemas ?? {};
    const legacy = JSON.stringify(schemas.ApiError ?? {});
    const problem = JSON.stringify(schemas.ProblemDetails ?? {});

    expect(legacy).toContain('"code"');
    expect(legacy).toContain('"error"');
    expect(legacy).toContain('"requestId"');

    for (const field of ["type", "title", "status", "detail", "code", "error", "requestId"]) {
      expect(problem, `ProblemDetails must document ${field}`).toContain(`"${field}"`);
    }
    expect(problem).toContain("application/problem+json");
  });

  it("documents the SSE updates endpoint with a text/event-stream response", async () => {
    const spec = await getSpec();
    const paths = spec.paths as OpenApiPaths;

    for (const path of ["/streams/{id}/updates", "/v1/streams/{id}/updates"]) {
      const operation = paths[path]?.get;
      expect(operation, `${path} operation must be documented`).toBeDefined();
      const response = operation.responses?.["200"];
      expect(response?.content?.["text/event-stream"]).toBeDefined();
      expect(response.content["text/event-stream"].schema).toMatchObject({ type: "string" });
      expect(JSON.stringify(response.headers?.["Content-Type"] ?? {})).toContain(
        "text/event-stream",
      );
    }
  });

  it("documents every path both with and without the /v1 prefix", async () => {
    const spec = await getSpec();
    const paths = spec.paths as OpenApiPaths;
    const specPaths = Object.keys(paths);

    for (const path of specPaths) {
      const pair = pairedPath(path);
      expect(specPaths, `${path} must be paired with ${pair}`).toContain(pair);

      const methods = Object.keys(paths[path]).filter((method) => HTTP_METHODS.has(method)).sort();
      const pairedMethods = Object.keys(paths[pair])
        .filter((method) => HTTP_METHODS.has(method))
        .sort();
      expect(pairedMethods, `${path} and ${pair} must document the same methods`).toEqual(methods);
    }
  });

  it("documents every path as a reachable route with and without the /v1 prefix", async () => {
    const { app, spec } = await buildSpecApp();
    try {
      const paths = spec.paths as OpenApiPaths;
      for (const [path, pathItem] of Object.entries(paths)) {
        for (const method of Object.keys(pathItem).filter((name) => HTTP_METHODS.has(name))) {
          expect(
            app.hasRoute({ method: method.toUpperCase() as any, url: toFastifyPath(path) }),
            `${method.toUpperCase()} ${path} is documented but not registered`,
          ).toBe(true);
        }
      }
    } finally {
      await app.close();
    }
  });

  it("includes every registered route with a documented response", async () => {
    const { app, spec } = await buildSpecApp();
    try {
      const routes = registeredRoutes(app);
      expect(routes.length).toBeGreaterThan(0);

      for (const route of routes) {
        expect(
          (spec.paths as OpenApiPaths)[route.path]?.[route.method],
          `${route.method.toUpperCase()} ${route.path} is registered but missing from OpenAPI`,
        ).toBeDefined();
      }
      expect(findUndocumentedRoutes(routes, spec)).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("flags a newly registered route that has no documentation", async () => {
    const { app, spec } = await buildSpecApp(async (instance) => {
      instance.get("/__undocumented", async () => ({ ok: true }));
    });
    try {
      expect(findUndocumentedRoutes(registeredRoutes(app), spec)).toContain(
        "GET /__undocumented",
      );
    } finally {
      await app.close();
    }
  });
});

describe("GET /docs/yaml (OpenAPI spec — YAML)", () => {
  it("responds with 200 and YAML content type", async () => {
    const app = await buildServer();
    await app.register(streamRoutes);
    await app.register(statusRoutes);
    await app.ready();

    const response = await app.inject({ method: "GET", url: "/docs/yaml" });
    await app.close();

    expect(response.statusCode).toBe(200);
    // YAML variant should not be JSON
    expect(response.headers["content-type"]).toContain("yaml");
    // A minimal sanity check: the body starts with the openapi version line.
    expect(response.body).toContain("openapi:");
    expect(response.body).toContain("TricklePay API");
  });
});


describe("README endpoint table", () => {
  it("contains every generated OpenAPI route except documentation endpoints", async () => {
    const spec = await getSpec();
    const paths = spec.paths as Record<string, Record<string, unknown>>;
    const expected = new Set<string>();
    for (const [path, methods] of Object.entries(paths)) {
      if (path.startsWith("/docs") || path.startsWith("/v1/") || path === "/v1") continue;
      for (const method of Object.keys(methods)) if (["get","post","put","patch","delete","head"].includes(method)) expected.add(`${method.toUpperCase()} ${path}`);
    }
    const readme = (await import("node:fs/promises")).readFile(new URL("../../README.md", import.meta.url), "utf8");
    const actual = new Set<string>();
    for (const line of (await readme).split("\n")) { const m=line.match(/^\| `?(GET|POST|PUT|PATCH|DELETE|HEAD)`? \| `([^`]+)` \|/); if (m) actual.add(`${m[1]} ${m[2]}`); }
    expect([...expected].filter((x) => !actual.has(x))).toEqual([]);
    // Production-only routes are documented in README but not mounted by the
    // lightweight server subset used by getSpec().
    const productionOnly = new Set(["GET /metrics", "POST /admin/replay"]);
    expect([...actual].filter((x) => !expected.has(x) && !productionOnly.has(x))).toEqual([]);
  });
});
