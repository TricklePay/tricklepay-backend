import type { ServerResponse } from "node:http";
import { connect as connectTcp, type Socket } from "node:net";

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
const { createShutdown } = await import("../../src/shutdown.js");

const STREAM_ID = 42n;
const apps: FastifyInstance[] = [];
const controllers: AbortController[] = [];
const rawSockets: Socket[] = [];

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
  for (const socket of rawSockets.splice(0)) {
    socket.destroy();
  }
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

  it("streams an update event emitted on the bus without querying again", async () => {
    const baseUrl = await startServer();
    const initial = makeStream({ withdrawn: 0n });
    const updated = makeStream({ withdrawn: 250n, updatedLedger: 102 });
    mocks.getStream.mockResolvedValueOnce(initial);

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
    expect(mocks.getStream).toHaveBeenCalledTimes(1);

    controller.abort();
    await reader.read().catch(() => undefined);
    await waitFor(() => getActiveSseConnectionCount() === 0);
  });

  it("reads the stream row once per event for ten concurrent viewers and computes figures at send time", async () => {
    const baseUrl = await startServer({ maxConnections: 20 });
    const initial = makeStream({
      totalAmount: 1000n,
      withdrawn: 0n,
      startTime: 1_700_000_000n,
      endTime: 1_700_003_600n,
      cliffTime: 1_700_000_000n,
    });
    const updated = makeStream({
      totalAmount: 1000n,
      withdrawn: 250n,
      startTime: 1_700_000_000n,
      endTime: 1_700_003_600n,
      cliffTime: 1_700_000_000n,
      updatedLedger: 102,
    });
    mocks.getStream.mockResolvedValue(initial);

    const viewers = await Promise.all(
      Array.from({ length: 10 }, async () => {
        const { response } = await openSse(baseUrl);
        expect(response.status).toBe(200);
        return response.body!.getReader();
      }),
    );
    await Promise.all(viewers.map((reader) => readUntil(reader, ": connected")));

    expect(mocks.getStream).toHaveBeenCalledTimes(10);
    expect(getActiveSseConnectionCount()).toBe(10);
    mocks.getStream.mockClear();

    // Emit while the clock is halfway through the stream. The view's derived
    // figures must reflect this send-time clock rather than a cached view.
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_001_800 * 1000);
    try {
      streamEventBus.emitStreamUpdate({
        streamId: STREAM_ID,
        kind: "withdrawn",
        stream: updated,
        eventId: "event-1",
        ledger: 102,
      });
    } finally {
      nowSpy.mockRestore();
    }

    const texts = await Promise.all(viewers.map((reader) => readUntil(reader, "\n\n")));
    expect(mocks.getStream).not.toHaveBeenCalled();
    for (const text of texts) {
      expect(text).toContain("event: update\n");
      const dataLine = text
        .split("\n")
        .find((line) => line.startsWith("data: "));
      expect(dataLine).toBeDefined();
      const payload = JSON.parse(dataLine!.slice("data: ".length)) as {
        kind: string;
        stream: {
          id: string;
          withdrawn: string;
          vested: string;
          withdrawable: string;
          locked: string;
          progress: number;
          status: string;
        };
      };
      expect(payload.kind).toBe("withdrawn");
      expect(payload.stream).toMatchObject({
        id: STREAM_ID.toString(),
        withdrawn: "250",
        vested: "500",
        withdrawable: "250",
        locked: "500",
        progress: 5000,
        status: "streaming",
      });
    }
  });

  it("cleans up on heartbeat when the response socket is destroyed", async () => {
    const app = await buildServer();
    apps.push(app);
    let rawResponse: ServerResponse | undefined;
    app.addHook("onRequest", (request, reply, done) => {
      if (request.url.endsWith("/updates")) {
        rawResponse = reply.raw;
      }
      done();
    });
    await app.register(streamUpdateRoutes, { heartbeatIntervalMs: 25, timeoutMs: 60_000 });
    await app.ready();
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    mocks.getStream.mockResolvedValue(makeStream());

    const { response, controller } = await openSse(baseUrl);
    const reader = response.body!.getReader();
    await readUntil(reader, ": connected");
    expect(getActiveSseConnectionCount()).toBe(1);
    expect(rawResponse).toBeDefined();

    Object.defineProperty(rawResponse!, "destroyed", { configurable: true, value: true });
    await waitFor(() => getActiveSseConnectionCount() === 0, 500);

    controller.abort();
    await reader.read().catch(() => undefined);
  });

  it("cleans up on heartbeat when writing a keepalive fails", async () => {
    const app = await buildServer();
    apps.push(app);
    let rawResponse: ServerResponse | undefined;
    app.addHook("onRequest", (request, reply, done) => {
      if (request.url.endsWith("/updates")) {
        rawResponse = reply.raw;
      }
      done();
    });
    await app.register(streamUpdateRoutes, { heartbeatIntervalMs: 25, timeoutMs: 60_000 });
    await app.ready();
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    mocks.getStream.mockResolvedValue(makeStream());

    const { response, controller } = await openSse(baseUrl);
    const reader = response.body!.getReader();
    await readUntil(reader, ": connected");
    expect(getActiveSseConnectionCount()).toBe(1);
    expect(rawResponse).toBeDefined();

    const raw = rawResponse!;
    const originalWrite = raw.write.bind(raw) as (...args: unknown[]) => boolean;
    raw.write = ((...args: unknown[]) => {
      const [chunk, encodingOrCallback, callback] = args;
      if (typeof chunk === "string" && chunk.includes(": heartbeat")) {
        const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
        if (typeof cb === "function") {
          process.nextTick(() => cb(new Error("write failed")));
        }
        return false;
      }
      return originalWrite(...args);
    }) as typeof raw.write;

    await waitFor(() => getActiveSseConnectionCount() === 0, 500);

    controller.abort();
    await reader.read().catch(() => undefined);
  });

  it("frees the slot within one heartbeat after the client socket closes abruptly", async () => {
    const baseUrl = await startServer({ heartbeatIntervalMs: 25, timeoutMs: 60_000 });
    const port = Number(new URL(baseUrl).port);
    mocks.getStream.mockResolvedValue(makeStream());

    const socket = connectTcp({ host: "127.0.0.1", port });
    rawSockets.push(socket);
    let received = "";
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.on("connect", () => {
        socket.write(
          `GET /streams/${STREAM_ID}/updates HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n`,
        );
      });
      socket.on("data", (chunk: Buffer) => {
        received += chunk.toString("utf8");
        if (received.includes(": connected")) resolve();
      });
    });
    expect(getActiveSseConnectionCount()).toBe(1);

    socket.destroy();
    await waitFor(() => getActiveSseConnectionCount() === 0, 500);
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

  it("ends open streams when the server closes", async () => {
    const baseUrl = await startServer({ heartbeatIntervalMs: 5000, timeoutMs: 60_000 });
    mocks.getStream.mockResolvedValue(makeStream());

    const { response, controller } = await openSse(baseUrl);
    const reader = response.body!.getReader();
    await readUntil(reader, ": connected");
    expect(getActiveSseConnectionCount()).toBe(1);

    const app = apps[apps.length - 1];
    // Close explicitly here; remove it so afterEach does not close it twice.
    apps.splice(apps.indexOf(app), 1);
    const started = Date.now();
    await app.close();
    expect(Date.now() - started).toBeLessThan(2000);

    // The response stream ends instead of waiting for the five-minute timeout.
    await readToEnd(reader, 2000);
    expect(getActiveSseConnectionCount()).toBe(0);
    controller.abort();
  });

  it("completes shutdown while an event stream is open", async () => {
    const baseUrl = await startServer({ heartbeatIntervalMs: 5000, timeoutMs: 60_000 });
    mocks.getStream.mockResolvedValue(makeStream());

    const { response, controller } = await openSse(baseUrl);
    const reader = response.body!.getReader();
    await readUntil(reader, ": connected");
    expect(getActiveSseConnectionCount()).toBe(1);

    const app = apps[apps.length - 1];
    // Shut down explicitly here; remove it so afterEach does not close it twice.
    apps.splice(apps.indexOf(app), 1);
    const exit = vi.fn();
    const disconnect = vi.fn(async () => {});
    const shutdown = createShutdown({
      poller: { stop: vi.fn() },
      app,
      disconnect,
      logger: { info: vi.fn() },
      exit,
    });

    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      shutdown("SIGTERM"),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("shutdown did not complete")), 2000);
      }),
    ]).finally(() => clearTimeout(timer));

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    // The client sees the connection end, and the counter returns to zero.
    await readToEnd(reader, 2000);
    expect(getActiveSseConnectionCount()).toBe(0);
    controller.abort();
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
