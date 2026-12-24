import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_LAG_WARN_LEDGERS,
  DEFAULT_MAX_BACKOFF_MS,
  DEFAULT_MAX_PAGES_PER_TICK,
  DEFAULT_RATE_LIMIT_DETAIL_MAX,
  DEFAULT_RATE_LIMIT_DETAIL_WINDOW_MS,
  DEFAULT_RATE_LIMIT_LIST_MAX,
  DEFAULT_RATE_LIMIT_LIST_WINDOW_MS,
  DEFAULT_RATE_LIMIT_MAX,
  DEFAULT_RATE_LIMIT_SUMMARY_MAX,
  DEFAULT_RATE_LIMIT_SUMMARY_WINDOW_MS,
  DEFAULT_RATE_LIMIT_UPDATES_MAX,
  DEFAULT_RATE_LIMIT_UPDATES_WINDOW_MS,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  DEFAULT_READINESS_RETRY_AFTER_SECONDS,
  DEFAULT_COMPRESSION_THRESHOLD_BYTES,
  DEFAULT_STREAM_SUMMARY_CACHE_TTL_MS,
  DEFAULT_TOKEN_LIST_CACHE_TTL_MS,
  MIN_POLL_INTERVAL_MS,
  isLocalUrl,
  loadConfig,
  type Config,
} from "../src/config.js";

// `isLocalUrl` is tested in isolation first, then `loadConfig` is exercised
// to confirm the validation fires at the right place with a readable message.
// The ambient environment is patched per test so the module-level loadEnvFile
// call does not interfere.

const BASE_ENV: Record<string, string> = {
  DATABASE_URL: "postgresql://localhost:5432/test",
  STREAM_CONTRACT_ID: "CDMB62RVYAXJJNYYH7K442SHSAJIXTZ6K7JANGSMQF2T7MHCTVSK75SW",
  NETWORK: "testnet",
};

function withEnv(overrides: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys({ ...BASE_ENV, ...overrides })) {
    saved[key] = process.env[key];
  }
  for (const [key, value] of Object.entries({ ...BASE_ENV, ...overrides })) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

describe("loadConfig network passphrases", () => {
  it.each([
    ["testnet", "Test SDF Network ; September 2015"],
    ["mainnet", "Public Global Stellar Network ; September 2015"],
  ])("uses the exact Stellar passphrase for %s", (network, passphrase) => {
    withEnv({ NETWORK: network, SOROBAN_RPC_URL: undefined }, () => {
      expect(loadConfig().networkPassphrase).toBe(passphrase);
    });
  });

  it("rejects an unknown network with the existing error", () => {
    withEnv({ NETWORK: "unknown", SOROBAN_RPC_URL: undefined }, () => {
      expect(() => loadConfig()).toThrow(
        'Unknown NETWORK "unknown"; expected "testnet" or "mainnet"',
      );
    });
  });
});

describe("isLocalUrl", () => {
  it("accepts localhost", () => {
    expect(isLocalUrl("http://localhost:8000")).toBe(true);
  });

  it("accepts 127.0.0.1", () => {
    expect(isLocalUrl("http://127.0.0.1:8000")).toBe(true);
  });

  it("accepts other 127.x.x.x addresses", () => {
    expect(isLocalUrl("http://127.0.0.2:8000")).toBe(true);
    expect(isLocalUrl("http://127.1.2.3")).toBe(true);
    expect(isLocalUrl("http://127.5.5.5")).toBe(true);
  });

  it("accepts the IPv6 loopback", () => {
    expect(isLocalUrl("http://[::1]:8000")).toBe(true);
  });

  it("rejects a public hostname", () => {
    expect(isLocalUrl("http://soroban-testnet.stellar.org")).toBe(false);
  });

  it("rejects an IP address outside loopback range", () => {
    expect(isLocalUrl("http://192.168.1.1")).toBe(false);
    expect(isLocalUrl("http://10.0.0.1")).toBe(false);
  });

  it("returns false for a malformed URL", () => {
    expect(isLocalUrl("not-a-url")).toBe(false);
  });

  it("is not confused by a hostname that merely contains '127'", () => {
    expect(isLocalUrl("http://host127.example.com")).toBe(false);
  });

  it("rejects a public hostname that merely begins with '127.'", () => {
    expect(isLocalUrl("http://127.evil.com/rpc")).toBe(false);
    expect(isLocalUrl("http://127.0.0.1.attacker.io/rpc")).toBe(false);
  });
});

describe("loadConfig — default values for unset optional settings", () => {
  it("uses the documented defaults for every optional value", () => {
    withEnv(
      {
        NETWORK: undefined,
        SOROBAN_RPC_URL: undefined,
        PORT: undefined,
        HOST: undefined,
        BODY_LIMIT: undefined,
        QUERY_STRING_LIMIT: undefined,
        INDEXER_POLL_INTERVAL_MS: undefined,
        INDEXER_START_LEDGER: undefined,
        INDEXER_BACKOFF_MAX_MS: undefined,
        INDEXER_MAX_PAGES_PER_TICK: undefined,
        INDEXER_LAG_WARN_LEDGERS: undefined,
        STREAM_SUMMARY_CACHE_TTL_MS: undefined,
        TRUSTED_PROXIES: undefined,
        READINESS_RETRY_AFTER_SECONDS: undefined,
        PUBLIC_BASE_URL: undefined,
        COMPRESSION_THRESHOLD_BYTES: undefined,
        RATE_LIMIT_MAX: undefined,
        RATE_LIMIT_WINDOW_MS: undefined,
        RATE_LIMIT_DETAIL_MAX: undefined,
        RATE_LIMIT_DETAIL_WINDOW_MS: undefined,
        RATE_LIMIT_LIST_MAX: undefined,
        RATE_LIMIT_LIST_WINDOW_MS: undefined,
        RATE_LIMIT_SUMMARY_MAX: undefined,
        RATE_LIMIT_SUMMARY_WINDOW_MS: undefined,
        RATE_LIMIT_UPDATES_MAX: undefined,
        RATE_LIMIT_UPDATES_WINDOW_MS: undefined,
      },
      () => {
        expect(loadConfig()).toMatchObject({
          network: "testnet",
          rpcUrl: "https://soroban-testnet.stellar.org",
          port: 3000,
          host: "0.0.0.0",
          publicBaseUrl: "http://localhost:3000",
          pollIntervalMs: 5000,
          startLedger: 0,
          maxBackoffMs: DEFAULT_MAX_BACKOFF_MS,
          maxPagesPerTick: DEFAULT_MAX_PAGES_PER_TICK,
          lagWarnLedgers: DEFAULT_LAG_WARN_LEDGERS,
          summaryCacheTtlMs: DEFAULT_STREAM_SUMMARY_CACHE_TTL_MS,
          tokenListCacheTtlMs: DEFAULT_TOKEN_LIST_CACHE_TTL_MS,
          bodyLimit: 1048576,
          queryStringLimit: 2048,
          compressionThresholdBytes: DEFAULT_COMPRESSION_THRESHOLD_BYTES,
          trustedProxies: [],
          rateLimitMax: DEFAULT_RATE_LIMIT_MAX,
          rateLimitWindowMs: DEFAULT_RATE_LIMIT_WINDOW_MS,
          rateLimitDetailMax: DEFAULT_RATE_LIMIT_DETAIL_MAX,
          rateLimitDetailWindowMs: DEFAULT_RATE_LIMIT_DETAIL_WINDOW_MS,
          rateLimitListMax: DEFAULT_RATE_LIMIT_LIST_MAX,
          rateLimitListWindowMs: DEFAULT_RATE_LIMIT_LIST_WINDOW_MS,
          rateLimitSummaryMax: DEFAULT_RATE_LIMIT_SUMMARY_MAX,
          rateLimitSummaryWindowMs: DEFAULT_RATE_LIMIT_SUMMARY_WINDOW_MS,
          rateLimitUpdatesMax: DEFAULT_RATE_LIMIT_UPDATES_MAX,
          rateLimitUpdatesWindowMs: DEFAULT_RATE_LIMIT_UPDATES_WINDOW_MS,
          readinessRetryAfterSeconds: DEFAULT_READINESS_RETRY_AFTER_SECONDS,
        });
      },
    );
  });

  it("loads custom request rate limits", () => {
    withEnv({ RATE_LIMIT_MAX: "25", RATE_LIMIT_WINDOW_MS: "30000" }, () => {
      expect(loadConfig()).toMatchObject({ rateLimitMax: 25, rateLimitWindowMs: 30000 });
    });
  });

  it.each([
    {
      name: "RATE_LIMIT_MAX",
      key: "rateLimitMax",
      documentedDefault: 100,
      validValue: 250,
    },
    {
      name: "RATE_LIMIT_WINDOW_MS",
      key: "rateLimitWindowMs",
      documentedDefault: 60000,
      validValue: 45000,
    },
    {
      name: "RATE_LIMIT_DETAIL_MAX",
      key: "rateLimitDetailMax",
      documentedDefault: 200,
      validValue: 300,
    },
    {
      name: "RATE_LIMIT_DETAIL_WINDOW_MS",
      key: "rateLimitDetailWindowMs",
      documentedDefault: 60000,
      validValue: 45000,
    },
    {
      name: "RATE_LIMIT_LIST_MAX",
      key: "rateLimitListMax",
      documentedDefault: 50,
      validValue: 75,
    },
    {
      name: "RATE_LIMIT_LIST_WINDOW_MS",
      key: "rateLimitListWindowMs",
      documentedDefault: 60000,
      validValue: 45000,
    },
    {
      name: "RATE_LIMIT_SUMMARY_MAX",
      key: "rateLimitSummaryMax",
      documentedDefault: 20,
      validValue: 30,
    },
    {
      name: "RATE_LIMIT_SUMMARY_WINDOW_MS",
      key: "rateLimitSummaryWindowMs",
      documentedDefault: 60000,
      validValue: 45000,
    },
    {
      name: "RATE_LIMIT_UPDATES_MAX",
      key: "rateLimitUpdatesMax",
      documentedDefault: 10,
      validValue: 20,
    },
    {
      name: "RATE_LIMIT_UPDATES_WINDOW_MS",
      key: "rateLimitUpdatesWindowMs",
      documentedDefault: 60000,
      validValue: 45000,
    },
  ] as const)(
    "$name defaults to the documented value and validates input",
    ({ name, key, documentedDefault, validValue }) => {
      withEnv({ [name]: undefined }, () => {
        const config = loadConfig();
        expect(config[key]).toBe(documentedDefault);
      });

      withEnv({ [name]: String(validValue) }, () => {
        const config = loadConfig();
        expect(config[key]).toBe(validValue);
      });

      withEnv({ [name]: "0" }, () => {
        expect(() => loadConfig()).toThrow(new RegExp(`${name} must be greater than zero`));
      });

      withEnv({ [name]: "-1" }, () => {
        expect(() => loadConfig()).toThrow(
          new RegExp(`Environment variable ${name} must be a non-negative integer`),
        );
      });

      withEnv({ [name]: "not-a-number" }, () => {
        expect(() => loadConfig()).toThrow(
          new RegExp(`Environment variable ${name} must be a non-negative integer`),
        );
      });
    },
  );

  it("loads a custom readiness Retry-After value", () => {
    withEnv({ READINESS_RETRY_AFTER_SECONDS: "30" }, () => {
      expect(loadConfig().readinessRetryAfterSeconds).toBe(30);
    });
  });

  it("loads an explicit public base URL", () => {
    withEnv({ PUBLIC_BASE_URL: "https://api.tricklepay.example" }, () => {
      expect(loadConfig().publicBaseUrl).toBe("https://api.tricklepay.example");
    });
  });

  it("derives the public base URL from the configured host and port", () => {
    withEnv({ HOST: "api.internal", PORT: "8080", PUBLIC_BASE_URL: undefined }, () => {
      expect(loadConfig().publicBaseUrl).toBe("http://api.internal:8080");
    });
  });

  it("loads a custom compression threshold", () => {
    withEnv({ COMPRESSION_THRESHOLD_BYTES: "4096" }, () => {
      expect(loadConfig().compressionThresholdBytes).toBe(4096);
    });
  });

  it("switches the default RPC URL to the selected network", () => {
    withEnv({ NETWORK: "mainnet", SOROBAN_RPC_URL: undefined }, () => {
      expect(loadConfig()).toMatchObject({
        network: "mainnet",
        rpcUrl: "https://mainnet.sorobanrpc.com",
      });
    });
  });
});

describe("loadConfig — TOKEN_LIST_CACHE_TTL_MS", () => {
  it("accepts a configured non-negative TTL", () => {
    withEnv({ TOKEN_LIST_CACHE_TTL_MS: "2500" }, () => {
      expect(loadConfig().tokenListCacheTtlMs).toBe(2500);
    });
    withEnv({ TOKEN_LIST_CACHE_TTL_MS: "0" }, () => {
      expect(loadConfig().tokenListCacheTtlMs).toBe(0);
    });
  });

  it("rejects negative values", () => {
    withEnv({ TOKEN_LIST_CACHE_TTL_MS: "-1" }, () => {
      expect(() => loadConfig()).toThrow(
        "Environment variable TOKEN_LIST_CACHE_TTL_MS must be a non-negative integer",
      );
    });
  });
});

describe("loadConfig — STREAM_SUMMARY_CACHE_TTL_MS", () => {
  it("accepts a configured non-negative TTL", () => {
    withEnv({ STREAM_SUMMARY_CACHE_TTL_MS: "2500" }, () => {
      expect(loadConfig().summaryCacheTtlMs).toBe(2500);
    });
    withEnv({ STREAM_SUMMARY_CACHE_TTL_MS: "0" }, () => {
      expect(loadConfig().summaryCacheTtlMs).toBe(0);
    });
  });

  it("rejects negative values", () => {
    withEnv({ STREAM_SUMMARY_CACHE_TTL_MS: "-1" }, () => {
      expect(() => loadConfig()).toThrow(
        "Environment variable STREAM_SUMMARY_CACHE_TTL_MS must be a non-negative integer",
      );
    });
  });
});

describe("loadConfig — RPC URL validation", () => {
  it("accepts an https:// URL for a remote host", () => {
    withEnv({ SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org" }, () => {
      expect(() => loadConfig()).not.toThrow();
    });
  });

  it("accepts http:// for localhost", () => {
    withEnv({ SOROBAN_RPC_URL: "http://localhost:8000" }, () => {
      expect(() => loadConfig()).not.toThrow();
    });
  });

  it("accepts http:// for 127.0.0.1", () => {
    withEnv({ SOROBAN_RPC_URL: "http://127.0.0.1:8000" }, () => {
      expect(() => loadConfig()).not.toThrow();
    });
  });

  it("rejects a remote http:// URL with a clear message", () => {
    const badUrl = "http://soroban-testnet.stellar.org";
    withEnv({ SOROBAN_RPC_URL: badUrl }, () => {
      expect(() => loadConfig()).toThrow(
        `SOROBAN_RPC_URL "${badUrl}" uses plain HTTP on a non-local host.`,
      );
    });
  });

  it("includes the offending URL in the error message", () => {
    const badUrl = "http://mainnet.sorobanrpc.com";
    withEnv({ SOROBAN_RPC_URL: badUrl }, () => {
      expect(() => loadConfig()).toThrow(badUrl);
    });
  });

  it("mentions HTTPS in the error message", () => {
    withEnv({ SOROBAN_RPC_URL: "http://example.com" }, () => {
      expect(() => loadConfig()).toThrow(/HTTPS/);
    });
  });
});

describe("loadConfig — STREAM_CONTRACT_ID validation", () => {
  it("accepts a valid contract id unchanged", () => {
    const valid = "CDMB62RVYAXJJNYYH7K442SHSAJIXTZ6K7JANGSMQF2T7MHCTVSK75SW";
    withEnv({ STREAM_CONTRACT_ID: valid }, () => {
      expect(loadConfig().contractId).toBe(valid);
    });
  });

  it("rejects a missing contract id before the server starts", () => {
    withEnv({ STREAM_CONTRACT_ID: undefined }, () => {
      expect(() => loadConfig()).toThrow(
        "Missing required environment variable: STREAM_CONTRACT_ID",
      );
    });
  });

  it("rejects an account address (G…) that is not a contract id", () => {
    const accountId = "GAHNMOIKVQNJMKYU34HLJZLJYLEEMODDCMLLI5ZMTA7RCVWVIVOPZZZT";
    withEnv({ STREAM_CONTRACT_ID: accountId }, () => {
      expect(() => loadConfig()).toThrow(
        `STREAM_CONTRACT_ID "${accountId}" is not a valid Soroban contract address`,
      );
    });
  });

  it("rejects a value that is not a StrKey at all", () => {
    withEnv({ STREAM_CONTRACT_ID: "my-contract" }, () => {
      expect(() => loadConfig()).toThrow(/not a valid Soroban contract address/);
    });
  });

  it("rejects a truncated id whose base32 checksum cannot decode", () => {
    withEnv({ STREAM_CONTRACT_ID: "CDMB62RVYAXJJNYYH7K442SH" }, () => {
      expect(() => loadConfig()).toThrow(/not a valid Soroban contract address/);
    });
  });

  it("names the setting in the rejection message", () => {
    withEnv({ STREAM_CONTRACT_ID: "hello" }, () => {
      expect(() => loadConfig()).toThrow(/^STREAM_CONTRACT_ID /);
    });
  });
});

describe("loadConfig — INDEXER_POLL_INTERVAL_MS bounds", () => {
  it("keeps the 5000 default when omitted or blank", () => {
    withEnv({ INDEXER_POLL_INTERVAL_MS: undefined }, () => {
      expect(loadConfig().pollIntervalMs).toBe(5000);
    });
    withEnv({ INDEXER_POLL_INTERVAL_MS: "   " }, () => {
      expect(loadConfig().pollIntervalMs).toBe(5000);
    });
  });

  it("accepts an ordinary interval", () => {
    withEnv({ INDEXER_POLL_INTERVAL_MS: "12000" }, () => {
      expect(loadConfig().pollIntervalMs).toBe(12000);
    });
  });

  it("accepts exactly the minimum interval", () => {
    withEnv({ INDEXER_POLL_INTERVAL_MS: String(MIN_POLL_INTERVAL_MS) }, () => {
      expect(loadConfig().pollIntervalMs).toBe(MIN_POLL_INTERVAL_MS);
    });
  });

  it("rejects zero, which would busy-loop the indexer", () => {
    withEnv({ INDEXER_POLL_INTERVAL_MS: "0" }, () => {
      expect(() => loadConfig()).toThrow(/INDEXER_POLL_INTERVAL_MS.*at least/);
    });
  });

  it("rejects intervals below the minimum", () => {
    withEnv({ INDEXER_POLL_INTERVAL_MS: String(MIN_POLL_INTERVAL_MS - 1) }, () => {
      expect(() => loadConfig()).toThrow(
        `INDEXER_POLL_INTERVAL_MS must be at least ${MIN_POLL_INTERVAL_MS}`,
      );
    });
  });

  it("rejects negative intervals", () => {
    withEnv({ INDEXER_POLL_INTERVAL_MS: "-1000" }, () => {
      expect(() => loadConfig()).toThrow(/INDEXER_POLL_INTERVAL_MS must be at least/);
    });
  });

  it("rejects non-integer values", () => {
    withEnv({ INDEXER_POLL_INTERVAL_MS: "1.5" }, () => {
      expect(() => loadConfig()).toThrow("INDEXER_POLL_INTERVAL_MS must be an integer");
    });
  });

  it("rejects values that do not parse as numbers", () => {
    withEnv({ INDEXER_POLL_INTERVAL_MS: "soon" }, () => {
      expect(() => loadConfig()).toThrow("INDEXER_POLL_INTERVAL_MS must be an integer");
    });
  });
});

describe("loadConfig — INDEXER_START_LEDGER bounds", () => {
  it("keeps zero semantics when omitted or zero", () => {
    withEnv({ INDEXER_START_LEDGER: undefined }, () => {
      expect(loadConfig().startLedger).toBe(0);
    });
    withEnv({ INDEXER_START_LEDGER: "0" }, () => {
      expect(loadConfig().startLedger).toBe(0);
    });
  });

  it("accepts a positive backfill ledger", () => {
    withEnv({ INDEXER_START_LEDGER: "1234567" }, () => {
      expect(loadConfig().startLedger).toBe(1234567);
    });
  });

  it("rejects negative ledgers with an actionable message", () => {
    withEnv({ INDEXER_START_LEDGER: "-1" }, () => {
      expect(() => loadConfig()).toThrow(
        "INDEXER_START_LEDGER must be a non-negative integer",
      );
    });
  });

  it("rejects fractional ledgers", () => {
    withEnv({ INDEXER_START_LEDGER: "12.5" }, () => {
      expect(() => loadConfig()).toThrow(
        "INDEXER_START_LEDGER must be a non-negative integer",
      );
    });
  });

  it("rejects ledgers that do not parse as numbers", () => {
    withEnv({ INDEXER_START_LEDGER: "latest" }, () => {
      expect(() => loadConfig()).toThrow(
        "INDEXER_START_LEDGER must be a non-negative integer",
      );
    });
  });
});

describe("loadConfig — INDEXER_BACKOFF_MAX_MS bounds", () => {
  it("keeps the default when omitted or blank", () => {
    withEnv({ INDEXER_BACKOFF_MAX_MS: undefined }, () => {
      expect(loadConfig().maxBackoffMs).toBe(DEFAULT_MAX_BACKOFF_MS);
    });
    withEnv({ INDEXER_BACKOFF_MAX_MS: "   " }, () => {
      expect(loadConfig().maxBackoffMs).toBe(DEFAULT_MAX_BACKOFF_MS);
    });
  });

  it("accepts an ordinary ceiling", () => {
    withEnv({ INDEXER_BACKOFF_MAX_MS: "30000" }, () => {
      expect(loadConfig().maxBackoffMs).toBe(30000);
    });
  });

  it("rejects zero, which would remove the backoff ceiling", () => {
    withEnv({ INDEXER_BACKOFF_MAX_MS: "0" }, () => {
      expect(() => loadConfig()).toThrow(/INDEXER_BACKOFF_MAX_MS.*at least/);
    });
  });

  it("rejects negative ceilings", () => {
    withEnv({ INDEXER_BACKOFF_MAX_MS: "-1" }, () => {
      expect(() => loadConfig()).toThrow(
        `INDEXER_BACKOFF_MAX_MS must be at least ${MIN_POLL_INTERVAL_MS}`,
      );
    });
  });

  it("rejects non-integer values", () => {
    withEnv({ INDEXER_BACKOFF_MAX_MS: "1.5" }, () => {
      expect(() => loadConfig()).toThrow("INDEXER_BACKOFF_MAX_MS must be an integer");
    });
  });

  it("rejects values that do not parse as numbers", () => {
    withEnv({ INDEXER_BACKOFF_MAX_MS: "long" }, () => {
      expect(() => loadConfig()).toThrow("INDEXER_BACKOFF_MAX_MS must be an integer");
    });
  });
});

describe("loadConfig — INDEXER_MAX_PAGES_PER_TICK bounds", () => {
  it("keeps the default when omitted or blank", () => {
    withEnv({ INDEXER_MAX_PAGES_PER_TICK: undefined }, () => {
      expect(loadConfig().maxPagesPerTick).toBe(DEFAULT_MAX_PAGES_PER_TICK);
    });
    withEnv({ INDEXER_MAX_PAGES_PER_TICK: "   " }, () => {
      expect(loadConfig().maxPagesPerTick).toBe(DEFAULT_MAX_PAGES_PER_TICK);
    });
  });

  it("accepts an ordinary limit", () => {
    withEnv({ INDEXER_MAX_PAGES_PER_TICK: "500" }, () => {
      expect(loadConfig().maxPagesPerTick).toBe(500);
    });
  });

  it("accepts the minimum of one page", () => {
    withEnv({ INDEXER_MAX_PAGES_PER_TICK: "1" }, () => {
      expect(loadConfig().maxPagesPerTick).toBe(1);
    });
  });

  it("rejects zero, which would stop the indexer before any progress", () => {
    withEnv({ INDEXER_MAX_PAGES_PER_TICK: "0" }, () => {
      expect(() => loadConfig()).toThrow(/INDEXER_MAX_PAGES_PER_TICK.*at least/);
    });
  });

  it("rejects negative limits", () => {
    withEnv({ INDEXER_MAX_PAGES_PER_TICK: "-1" }, () => {
      expect(() => loadConfig()).toThrow(
        `INDEXER_MAX_PAGES_PER_TICK must be at least 1`,
      );
    });
  });

  it("rejects non-integer values", () => {
    withEnv({ INDEXER_MAX_PAGES_PER_TICK: "1.5" }, () => {
      expect(() => loadConfig()).toThrow("INDEXER_MAX_PAGES_PER_TICK must be an integer");
    });
  });

  it("rejects values that do not parse as numbers", () => {
    withEnv({ INDEXER_MAX_PAGES_PER_TICK: "many" }, () => {
      expect(() => loadConfig()).toThrow("INDEXER_MAX_PAGES_PER_TICK must be an integer");
    });
  });
});

describe("loadConfig — INDEXER_LAG_WARN_LEDGERS", () => {
  it("keeps the default when omitted or blank", () => {
    withEnv({ INDEXER_LAG_WARN_LEDGERS: undefined }, () => {
      expect(loadConfig().lagWarnLedgers).toBe(DEFAULT_LAG_WARN_LEDGERS);
    });
    withEnv({ INDEXER_LAG_WARN_LEDGERS: "   " }, () => {
      expect(loadConfig().lagWarnLedgers).toBe(DEFAULT_LAG_WARN_LEDGERS);
    });
  });

  it("accepts a custom threshold", () => {
    withEnv({ INDEXER_LAG_WARN_LEDGERS: "5000" }, () => {
      expect(loadConfig().lagWarnLedgers).toBe(5000);
    });
  });

  it("accepts zero, which disables the warning", () => {
    withEnv({ INDEXER_LAG_WARN_LEDGERS: "0" }, () => {
      expect(loadConfig().lagWarnLedgers).toBe(0);
    });
  });

  it("rejects negative and non-integer values", () => {
    withEnv({ INDEXER_LAG_WARN_LEDGERS: "-1" }, () => {
      expect(() => loadConfig()).toThrow("INDEXER_LAG_WARN_LEDGERS must be a non-negative integer");
    });
    withEnv({ INDEXER_LAG_WARN_LEDGERS: "lots" }, () => {
      expect(() => loadConfig()).toThrow("INDEXER_LAG_WARN_LEDGERS must be a non-negative integer");
    });
  });
});

describe("loadConfig — TRUSTED_PROXIES validation", () => {
  it("accepts a valid list of proxies", () => {
    withEnv({ TRUSTED_PROXIES: "10.0.0.1,10.0.0.2" }, () => {
      expect(loadConfig().trustedProxies).toEqual(["10.0.0.1", "10.0.0.2"]);
    });
  });

  it("rejects a malformed entry at startup", () => {
    // A malformed entry in the trusted proxy list must be rejected rather than
    // silently ignored, because silently ignoring it would honour forwarded headers
    // from an untrusted peer.
    withEnv({ TRUSTED_PROXIES: "10.0.0.1,not-an-ip" }, () => {
      expect(() => loadConfig()).toThrow();
    });
  });
});

describe("loadConfig — readonly configuration (#369)", () => {
  it("type prevents mutation of configuration properties", () => {
    // Verified at compile time via @ts-expect-error; typecheck fails if properties are mutable
    const mutate = (config: Config) => {
      // @ts-expect-error - mutation must fail typecheck (#369)
      config.port = 8080;
      // @ts-expect-error - mutation must fail typecheck (#369)
      config.host = "127.0.0.1";
      // @ts-expect-error - array mutation must fail typecheck (#369)
      config.trustedProxies.push("192.168.1.1");
    };
    expect(mutate).toBeDefined();
  });
});

describe("loadConfig — ENABLE_DOCS_UI", () => {
  it("enables the interactive docs by default", () => {
    withEnv({ ENABLE_DOCS_UI: undefined }, () => {
      expect(loadConfig().enableDocsUi).toBe(true);
    });
    withEnv({ ENABLE_DOCS_UI: "   " }, () => {
      expect(loadConfig().enableDocsUi).toBe(true);
    });
  });

  it("disables the UI for false spellings", () => {
    for (const value of ["false", "0", "no", "off", "FALSE"]) {
      withEnv({ ENABLE_DOCS_UI: value }, () => {
        expect(loadConfig().enableDocsUi).toBe(false);
      });
    }
  });

  it("keeps the UI for true spellings", () => {
    for (const value of ["true", "1", "yes", "on"]) {
      withEnv({ ENABLE_DOCS_UI: value }, () => {
        expect(loadConfig().enableDocsUi).toBe(true);
      });
    }
  });

  it("rejects an unrecognised value instead of guessing", () => {
    withEnv({ ENABLE_DOCS_UI: "flase" }, () => {
      expect(() => loadConfig()).toThrow(
        'Environment variable ENABLE_DOCS_UI must be "true" or "false"',
      );
    });
  });
});

describe("loadConfig — ADMIN_TOKEN", () => {
  it("rejects a token shorter than 32 characters", () => {
    withEnv({ ADMIN_TOKEN: "short" }, () => {
      expect(() => loadConfig()).toThrow(/ADMIN_TOKEN must be at least 32 characters/);
    });
  });

  it("keeps a valid token, trimmed", () => {
    const token = "a".repeat(32);
    withEnv({ ADMIN_TOKEN: `  ${token}  ` }, () => {
      expect(loadConfig().adminToken).toBe(token);
    });
  });

  it("disables admin endpoints for a whitespace-only value", () => {
    withEnv({ ADMIN_TOKEN: "   " }, () => {
      expect(loadConfig().adminToken).toBeUndefined();
    });
  });
});

describe("loadConfig — METRICS_TOKEN", () => {
  it("leaves the endpoint unauthenticated when unset or blank", () => {
    withEnv({ METRICS_TOKEN: undefined }, () => {
      expect(loadConfig().metricsToken).toBeUndefined();
    });
    withEnv({ METRICS_TOKEN: "   " }, () => {
      expect(loadConfig().metricsToken).toBeUndefined();
    });
  });

  it("keeps a configured token, trimmed", () => {
    withEnv({ METRICS_TOKEN: "  s3cret  " }, () => {
      expect(loadConfig().metricsToken).toBe("s3cret");
    });
  });
});


