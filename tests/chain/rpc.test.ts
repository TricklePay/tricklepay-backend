import { describe, expect, it, vi } from "vitest";

import { rpc } from "@stellar/stellar-sdk";

import { createRpcServer, verifyRpcEndpoint } from "../../src/chain/rpc.js";

import type { Config } from "../../src/config.js";

// `createRpcServer` wraps `rpc.Server` construction. The only behaviour under
// test here is the `allowHttp` flag: it must be true only for local http://
// URLs and false for everything else. The Server constructor itself is stubbed
// so no live network call is made.

// Capture the options passed to `rpc.Server` without running real networking.
// The SDK's `rpc` namespace is a frozen ESM export, so `Server` cannot be
// replaced with vi.spyOn; the module itself is mocked instead, keeping every
// other export intact.
const serverSpy = vi.hoisted(() => vi.fn());

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: class {
        constructor(url: string, opts?: object) {
          serverSpy(url, opts);
        }
      },
    },
  };
});

function configWith(rpcUrl: string): Config {
  return {
    rpcUrl,
    port: 3000,
    host: "0.0.0.0",
    publicBaseUrl: "http://localhost:3000",
    databaseUrl: "postgresql://localhost/test",
    network: "testnet",
    networkPassphrase: "Test SDF Network ; September 2015",
    contractId: "CDMB62RVYAXJJNYYH7K442SHSAJIXTZ6K7JANGSMQF2T7MHCTVSK75SW",
    pollIntervalMs: 5000,
    startLedger: 0,
    maxBackoffMs: 60000,
    maxPagesPerTick: 1000,
    lagWarnLedgers: 1000,
    bodyLimit: 1048576,
    queryStringLimit: 2048,
    compressionThresholdBytes: 1024,
    trustedProxies: [],
    rateLimitAllowlist: [],
    summaryCacheTtlMs: 2000,
    tokenListCacheTtlMs: 2000,
    readinessRetryAfterSeconds: 5,
    readyMaxStalenessMs: 0,
    enableDocsUi: true,
  };
}

describe("createRpcServer — allowHttp flag", () => {
  it("sets allowHttp=false for an https:// URL", () => {
    serverSpy.mockClear();
    createRpcServer(configWith("https://soroban-testnet.stellar.org"));
    expect(serverSpy).toHaveBeenCalledWith(
      "https://soroban-testnet.stellar.org",
      expect.objectContaining({ allowHttp: false }),
    );
  });

  it("sets allowHttp=true for http://localhost", () => {
    serverSpy.mockClear();
    createRpcServer(configWith("http://localhost:8000"));
    expect(serverSpy).toHaveBeenCalledWith(
      "http://localhost:8000",
      expect.objectContaining({ allowHttp: true }),
    );
  });

  it("sets allowHttp=true for http://127.0.0.1", () => {
    serverSpy.mockClear();
    createRpcServer(configWith("http://127.0.0.1:8000"));
    expect(serverSpy).toHaveBeenCalledWith(
      "http://127.0.0.1:8000",
      expect.objectContaining({ allowHttp: true }),
    );
  });

  it("sets allowHttp=false for a remote http:// URL", () => {
    // Config validation already blocks this at startup, but `createRpcServer`
    // must not open cleartext to a remote host if called by other means.
    serverSpy.mockClear();
    createRpcServer(configWith("http://soroban-testnet.stellar.org"));
    expect(serverSpy).toHaveBeenCalledWith(
      "http://soroban-testnet.stellar.org",
      expect.objectContaining({ allowHttp: false }),
    );
  });
});

describe("verifyRpcEndpoint", () => {
  it("fails clearly with the configured URL when the endpoint is unreachable", async () => {
    const endpoint = "http://127.0.0.1:1";
    const server = {
      getLatestLedger: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")),
    } as unknown as rpc.Server;

    await expect(verifyRpcEndpoint(server, endpoint)).rejects.toThrow(
      `Unable to reach configured Soroban RPC endpoint "${endpoint}": ECONNREFUSED`,
    );
  });
});
