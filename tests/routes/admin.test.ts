import Fastify from "fastify";

import type { FastifyInstance } from "fastify";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Config } from "../../src/config.js";

const mocks = vi.hoisted(() => ({
  replayFailedEvents: vi.fn(),
  createRpcServer: vi.fn(() => ({ kind: "test-rpc-server" })),
}));

vi.mock("../../src/chain/rpc.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/chain/rpc.js")>();
  return { ...actual, createRpcServer: mocks.createRpcServer };
});

vi.mock("../../src/indexer/replay.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/indexer/replay.js")>();
  return { ...actual, replayFailedEvents: mocks.replayFailedEvents };
});

const { adminRoutes } = await import("../../src/routes/admin.js");

const CONFIG = {
  adminToken: "admin-secret",
  contractId: "CA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  networkPassphrase: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.stellar.org",
} as unknown as Config;

const SUMMARY = { attempted: 5, succeeded: 3, failed: 2, dryRun: false };

async function makeApp(overrides: Partial<Config> = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(adminRoutes({ ...CONFIG, ...overrides } as Config));
  await app.ready();
  return app;
}

async function replay(
  app: FastifyInstance,
  options: { token?: string; payload?: Record<string, unknown> } = {},
) {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) {
    headers.authorization = options.token;
  }
  return app.inject({
    method: "POST",
    url: "/admin/replay",
    headers,
    payload: options.payload ?? {},
  });
}

beforeEach(() => {
  mocks.replayFailedEvents.mockReset();
  mocks.createRpcServer.mockClear();
  mocks.replayFailedEvents.mockResolvedValue(SUMMARY);
});

describe("POST /admin/replay", () => {
  it("is absent when ADMIN_TOKEN is not configured", async () => {
    const app = await makeApp({ adminToken: undefined });
    try {
      const response = await replay(app, { token: "Bearer admin-secret" });

      expect(response.statusCode).toBe(404);
      expect(mocks.createRpcServer).not.toHaveBeenCalled();
      expect(mocks.replayFailedEvents).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("rejects missing and malformed authorization headers with no side effects", async () => {
    const app = await makeApp();
    try {
      for (const token of [undefined, "", "Token admin-secret", "Bearer", "Bearer wrong-token"]) {
        const response = await replay(app, token === undefined ? {} : { token });

        expect(response.statusCode, `authorization=${JSON.stringify(token)}`).toBe(401);
        expect(response.json()).toMatchObject({
          code: "REQUEST_ERROR",
          requestId: expect.any(String),
        });
      }

      expect(mocks.createRpcServer).toHaveBeenCalledTimes(1);
      expect(mocks.replayFailedEvents).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("retries a bounded batch once and returns the replay counts", async () => {
    const app = await makeApp();
    try {
      mocks.replayFailedEvents.mockResolvedValueOnce({ ...SUMMARY, dryRun: true });
      const response = await replay(app, {
        token: "Bearer admin-secret",
        payload: { limit: 5, dryRun: true },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ attempted: 5, succeeded: 3, failed: 2, dryRun: true });
      expect(mocks.replayFailedEvents).toHaveBeenCalledTimes(1);
      expect(mocks.replayFailedEvents).toHaveBeenCalledWith(
        mocks.createRpcServer.mock.results[0].value,
        CONFIG.contractId,
        CONFIG.networkPassphrase,
        { limit: 5, dryRun: true },
      );
    } finally {
      await app.close();
    }
  });

  it("applies the default and maximum batch bounds", async () => {
    const app = await makeApp();
    try {
      const defaultResponse = await replay(app, { token: "Bearer admin-secret" });
      expect(defaultResponse.statusCode).toBe(200);
      expect(mocks.replayFailedEvents).toHaveBeenLastCalledWith(
        expect.anything(),
        CONFIG.contractId,
        CONFIG.networkPassphrase,
        { limit: 20, dryRun: false },
      );

      const maxResponse = await replay(app, {
        token: "Bearer admin-secret",
        payload: { limit: 1000 },
      });
      expect(maxResponse.statusCode).toBe(200);
      expect(mocks.replayFailedEvents).toHaveBeenLastCalledWith(
        expect.anything(),
        CONFIG.contractId,
        CONFIG.networkPassphrase,
        { limit: 1000, dryRun: false },
      );

      for (const limit of [0, 1001, 1.5]) {
        const response = await replay(app, {
          token: "Bearer admin-secret",
          payload: { limit },
        });
        expect(response.statusCode, `limit=${limit}`).toBe(400);
      }
      expect(mocks.replayFailedEvents).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });
});