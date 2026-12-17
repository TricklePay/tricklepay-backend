import type { Stream } from "@prisma/client";

import type { FastifyInstance } from "fastify";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getStream: vi.fn(),
}));

vi.mock("../../src/repositories/streams.js", () => ({
  getStream: mocks.getStream,
}));

const { streamEventBus } = await import("../../src/event-bus.js");
const { getActiveSseConnectionCount, streamUpdateRoutes } = await import(
  "../../src/routes/stream-updates.js"
);
const { buildServer } = await import("../../src/server.js");

const STREAM_ID = 42n;
const apps: FastifyInstance[] = [];
const controllers: AbortController[] = [];

function makeStream(overrides: Partial<Record<keyof Stream | "withdrawn", unknown>> = {}): Stream {
  return {
    streamId: STREAM_ID,
    sender: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    recipient: "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
    token: "CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7",
    totalAmount: 1000n,
    withdrawn: 0n,
    startTime: 1_700_000_000n,
    endTime: 1_700_003_600n,
    cliffTime: 1_700_000_000n,
    cancelled: false,
    createdLedger: 100,
    updatedLedger: 101,
    cancelledAt: null,
    recipientAmount: 0n,
    chainCreatedAt: null,
    reference: null,
    lastEventId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as unknown as Stream;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

async function startServer(
  routeOptions: Parameters<typeof streamUpdateRoutes>[1] = {},
  serverConfig: Parameters<typeof buildServer>[0] = {},
): Promise<string> {
  const app = await buildServer(serverConfig);
  apps.push(app);
  await app.register(streamUpdateRoutes, routeOptions);
  await app.ready();
  return app.listen({ port: 0, host: "127.0.0.1" });
}

async function openSse(
  baseUrl: string,
  headers: Record<string, string> = {},
  path = `/streams/${STREAM_ID}/updates`,
): Promise<{ response: Response; controller: AbortController }> {
  const controller = new AbortController();
  controllers.push(controller);
  const response = await fetch(`${baseUrl}${path}`, {
    headers,
    signal: controller.signal,
  });
  return { response, controller };
}

async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = 2000,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out waiting for SSE data")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  needle: string,
  timeoutMs = 2000,
): Promise<string> {
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let text = "";
  while (!text.includes(needle)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`timed out waiting for ${JSON.stringify(needle)}; received ${text}`);
    }
    const result = await readChunk(reader, remaining);
    if (result.done) break;
    text += decoder.decode(result.value, { stream: true });
  }
  return text;
}

async function readToEnd(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = 2000,
): Promise<string> {
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let text = "";
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`timed out reading SSE stream; received ${text}`);
    const result = await readChunk(reader, remaining);
    if (result.done) break;
    text += decoder.decode(result.value, { stream: true });
  }
  return text;
}

beforeEach(() => {
  mocks.getStream.mockReset();
});

afterEach(async () => {
  for (const controller of controllers.splice(0)) {
    controller.abort();
  }
  await waitFor(() => getActiveSseConnectionCount() === 0).catch(() => {});
  await Promise.all(
    apps.splice(0).map(async (app) => {
      app.server.closeAllConnections();
      await app.close();
    }),
  );
});

describe("GET /streams/:id/updates", () => {
  it("rejects malformed stream ids with 400", async () => {
    const baseUrl = await startServer();

    for (const id of ["abc", "1.5", "-1", "18446744073709551616", ""]) {
      const response = await fetch(`${baseUrl}/streams/${id}/updates`);
      expect(response.status, `id=${JSON.stringify(id)}`).toBe(400);
      const body = (await response.json()) as { code: string; requestId: string };
      expect(body.code).toBe("VALIDATION_ERROR");
      expect(body.requestId).toBeTruthy();
    }
    expect(mocks.getStream).not.toHaveBeenCalled();
  });

  it("returns 404 when the stream does not exist", async () => {
    const baseUrl = await startServer();
    mocks.getStream.mockResolvedValue(null);

    const response = await fetch(`${baseUrl}/streams/${STREAM_ID}/updates`);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      code: "NOT_FOUND",
      error: "stream not found",
    });
  });

  it("returns 503 at capacity and frees the slot when the client closes", async () => {
    const baseUrl = await startServer({ maxConnections: 1 });
    mocks.getStream.mockResolvedValue(makeStream());

    const first = await openSse(baseUrl);
    expect(first.response.status).toBe(200);
    expect(first.response.body).not.toBeNull();
    const reader = first.response.body!.getReader();
    await readUntil(reader, ": connected");

    expect(getActiveSseConnectionCount()).toBe(1);

    const second = await fetch(`${baseUrl}/streams/${STREAM_ID}/updates`);
    expect(second.status).toBe(503);
    await expect(second.json()).resolves.toMatchObject({
      code: "REQUEST_ERROR",
    });

    first.controller.abort();
    await reader.read().catch(() => undefined);
    await waitFor(() => getActiveSseConnectionCount() === 0);
  });

  it("streams an update event emitted on the bus", async () => {
    const baseUrl = await startServer();
    const initial = makeStream({ withdrawn: 0n });
    const updated = makeStream({ withdrawn: 250n, updatedLedger: 102 });
    mocks.getStream
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(updated);

    const { response, controller } = await openSse(baseUrl);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    await readUntil(reader, ": connected");

    streamEventBus.emitStreamUpdate({
      streamId: STREAM_ID,
      kind: "withdrawn",
      stream: updated,
      eventId: "event-1",
      ledger: 102,
    });

    const text = await readUntil(reader, "\n\n");
    expect(text).toContain("event: update\n");
    expect(text).toContain('"withdrawn":"250"');
    const dataLine = text
      .split("\n")
      .find((line) => line.startsWith("data: "));
    expect(dataLine).toBeDefined();
    const payload = JSON.parse(dataLine!.slice("data: ".length)) as {
      kind: string;
      stream: { id: string; withdrawn: string };
    };
    expect(payload.kind).toBe("withdrawn");
    expect(payload.stream.id).toBe(STREAM_ID.toString());
    expect(payload.stream.withdrawn).toBe("250");

    controller.abort();
    await reader.read().catch(() => undefined);
    await waitFor(() => getActiveSseConnectionCount() === 0);
  });

  it("sends heartbeat comments while the connection is open", async () => {
    const baseUrl = await startServer({ heartbeatIntervalMs: 25, timeoutMs: 5000 });
    mocks.getStream.mockResolvedValue(makeStream());

    const { response, controller } = await openSse(baseUrl);
    const reader = response.body!.getReader();
    const initial = await readUntil(reader, ": connected");
    expect(initial).toContain(": connected");
    const heartbeat = await readUntil(reader, ": heartbeat", 1000);
    expect(heartbeat).toContain(": heartbeat");

    controller.abort();
    await reader.read().catch(() => undefined);
    await waitFor(() => getActiveSseConnectionCount() === 0);
  });

  it("closes the connection on timeout and cleans up", async () => {
    const baseUrl = await startServer({ timeoutMs: 50, heartbeatIntervalMs: 5000 });
    mocks.getStream.mockResolvedValue(makeStream());

    const { response } = await openSse(baseUrl);
    const reader = response.body!.getReader();
    const text = await readToEnd(reader, 2000);

    expect(text).toContain(": connected");
    await waitFor(() => getActiveSseConnectionCount() === 0);
  });

  it("applies Fastify response headers including request id, CORS, and security headers", async () => {
    const origin = "https://frontend.example";
    const baseUrl = await startServer({}, { corsOrigin: origin });
    mocks.getStream.mockResolvedValue(makeStream());

    const { response, controller } = await openSse(baseUrl, {
      Origin: origin,
      "x-request-id": "sse-request-123",
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    expect(response.headers.get("x-request-id")).toBe("sse-request-123");
    expect(response.headers.get("access-control-allow-origin")).toBe(origin);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("permissions-policy")).toBeTruthy();
    expect(response.headers.get("content-security-policy")).toContain("default-src 'self'");

    const reader = response.body!.getReader();
    const text = await readUntil(reader, ": connected");
    expect(text).toContain(": connected");

    controller.abort();
    await reader.read().catch(() => undefined);
    await waitFor(() => getActiveSseConnectionCount() === 0);
  });
});
