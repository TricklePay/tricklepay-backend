import { setTimeout as delay } from "node:timers/promises";

import type { FastifyInstance } from "fastify";

import { afterEach, describe, expect, it } from "vitest";

import { requestSignalStorage } from "../../src/lib/request-context.js";
import { buildServer } from "../../src/server.js";

// The request context is an AsyncLocalStorage carrying the active request's
// AbortSignal. Background work must never inherit another request's signal,
// and the store must clear when a request or nested async scope finishes.

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("requestSignalStorage", () => {
  it("returns undefined outside a request", () => {
    expect(requestSignalStorage.getStore()).toBeUndefined();
  });

  it("isolates values across two concurrent async contexts", async () => {
    const firstSignal = new AbortController().signal;
    const secondSignal = new AbortController().signal;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observed: Array<{ id: string; before?: AbortSignal; after?: AbortSignal }> = [];

    const run = (id: string, signal: AbortSignal) =>
      requestSignalStorage.run(signal, async () => {
        const before = requestSignalStorage.getStore();
        await gate;
        const after = requestSignalStorage.getStore();
        observed.push({ id, before, after });
      });

    const first = run("first", firstSignal);
    const second = run("second", secondSignal);
    await Promise.resolve();

    // The caller's context is unaffected while both scopes are suspended.
    expect(requestSignalStorage.getStore()).toBeUndefined();

    release();
    await Promise.all([first, second]);

    expect(observed).toContainEqual({
      id: "first",
      before: firstSignal,
      after: firstSignal,
    });
    expect(observed).toContainEqual({
      id: "second",
      before: secondSignal,
      after: secondSignal,
    });
    expect(firstSignal).not.toBe(secondSignal);
    expect(requestSignalStorage.getStore()).toBeUndefined();
  });

  it("clears the value after the context finishes", async () => {
    const signal = new AbortController().signal;
    let inside: AbortSignal | undefined;

    await requestSignalStorage.run(signal, async () => {
      inside = requestSignalStorage.getStore();
    });

    expect(inside).toBe(signal);
    expect(requestSignalStorage.getStore()).toBeUndefined();
  });

  it("clears the value when the context rejects", async () => {
    const signal = new AbortController().signal;
    let inside: AbortSignal | undefined;

    await expect(
      requestSignalStorage.run(signal, async () => {
        inside = requestSignalStorage.getStore();
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(inside).toBe(signal);
    expect(requestSignalStorage.getStore()).toBeUndefined();
  });

  it("keeps concurrent server requests isolated and clears after they finish", async () => {
    const app = await buildServer();
    apps.push(app);
    const observed = new Map<string, { before?: AbortSignal; after?: AbortSignal }>();

    app.get("/_context/:key", async (request) => {
      const { key } = request.params as { key: string };
      const before = requestSignalStorage.getStore();
      await delay(key === "slow" ? 25 : 5);
      const after = requestSignalStorage.getStore();
      observed.set(key, { before, after });
      return { key };
    });
    await app.ready();

    const [slowResponse, fastResponse] = await Promise.all([
      app.inject({ method: "GET", url: "/_context/slow" }),
      app.inject({ method: "GET", url: "/_context/fast" }),
    ]);
    expect(slowResponse.statusCode).toBe(200);
    expect(fastResponse.statusCode).toBe(200);

    const slow = observed.get("slow");
    const fast = observed.get("fast");
    expect(slow?.before).toBeInstanceOf(AbortSignal);
    expect(fast?.before).toBeInstanceOf(AbortSignal);
    expect(slow?.after).toBe(slow?.before);
    expect(fast?.after).toBe(fast?.before);
    expect(slow?.before).not.toBe(fast?.before);
    expect(requestSignalStorage.getStore()).toBeUndefined();

    // A later request gets a fresh signal rather than the completed one.
    const laterResponse = await app.inject({ method: "GET", url: "/_context/later" });
    expect(laterResponse.statusCode).toBe(200);
    const later = observed.get("later");
    expect(later?.before).toBeInstanceOf(AbortSignal);
    expect(later?.before).toBe(later?.after);
    expect(later?.before).not.toBe(slow?.before);
    expect(later?.before).not.toBe(fast?.before);
    expect(requestSignalStorage.getStore()).toBeUndefined();
  });
});
