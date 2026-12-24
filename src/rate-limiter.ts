// Per-route-group rate limiting module.
//
// Different route groups have different computational costs:
// - Detail reads (GET /streams/:id) are cheap
// - List endpoints (GET /streams) are moderate
// - Summary endpoints (GET /streams/summary, GET /accounts/:address/summary) are expensive
//
// This module implements separate rate limit buckets per route group, so a
// client hammering /streams/summary does not exhaust its budget for cheaper
// detail reads.
//
// Stream update subscriptions (GET /streams/:id/updates) get their own
// "updates" group: each request is a long-lived connection attempt, so a
// client reconnecting in a loop is throttled separately and cannot exhaust
// the default bucket shared by every other route.

import { isIPv6 } from "node:net";
import type { FastifyRequest, FastifyReply } from "fastify";
import { errorCodeForStatus } from "./error-redaction.js";
import { rateLimitedTotal } from "./metrics.js";

export type RouteGroup = "detail" | "list" | "summary" | "updates" | "default";

export interface RouteGroupLimits {
  max: number;
  windowMs: number;
}

export interface RateLimiterConfig {
  // Per-group limits. Routes not matching a specific group use "default".
  groups: Record<RouteGroup, RouteGroupLimits>;
  // Maximum number of distinct client IPs to track in memory before evicting.
  maxTrackedClients: number;
  // Addresses that bypass rate limiting entirely.
  allowlist: readonly string[];
  // IPv6 clients are grouped by this many leading bits (default 64) so one
  // client cannot dodge its limit by rotating through the addresses of its
  // prefix. IPv4 and IPv4-mapped IPv6 addresses are keyed by the full address.
  ipv6PrefixLength?: number;
}

export const DEFAULT_IPV6_PREFIX_LENGTH = 64;

/** Expands an IPv6 address (no zone id) into its 8 hextets, or null if it is not one. */
function ipv6Hextets(ip: string): number[] | null {
  let address = ip;
  // An embedded IPv4 tail (e.g. ::ffff:1.2.3.4) becomes two hextets.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    address = `${address.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const parts = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  const hextets = parts.map((p) => Number.parseInt(p, 16));
  return hextets.length === 8 && hextets.every((h) => Number.isInteger(h) && h >= 0 && h <= 0xffff)
    ? hextets
    : null;
}

/**
 * The key a client is counted under (#886). IPv6 addresses are reduced to
 * their `prefixLength`-bit network, written as `<network>/<prefixLength>`.
 * IPv4 addresses, IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) and anything
 * that is not a parseable IPv6 address are returned unchanged.
 */
export function rateLimitClientKey(ip: string, prefixLength = DEFAULT_IPV6_PREFIX_LENGTH): string {
  if (!isIPv6(ip)) return ip;
  const hextets = ipv6Hextets(ip.split("%")[0]);
  if (!hextets) return ip;
  const mapped = hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff;
  if (mapped) return ip;
  const bits = Math.min(128, Math.max(0, Math.trunc(prefixLength)));
  const masked = hextets.map((h, i) => {
    const keep = Math.min(16, Math.max(0, bits - i * 16));
    return keep === 0 ? 0 : h & (0xffff << (16 - keep)) & 0xffff;
  });
  return `${masked.map((h) => h.toString(16)).join(":")}/${bits}`;
}

interface ClientWindow {
  requests: number;
  resetAt: number;
}

// Per-client, per-group rate limit state.
type ClientState = Map<RouteGroup, ClientWindow>;

const BYPASS_EXACT_PATHS = new Set([
  "/health",
  "/v1/health",
  "/ready",
  "/v1/ready",
  "/metrics",
  "/v1/metrics",
]);

const LIST_PATHS = new Set([
  "/streams",
  "/v1/streams",
  "/tokens",
  "/v1/tokens",
]);

const STREAM_UPDATES_PATTERN = /^\/(?:v1\/)?streams\/\d+\/updates$/;

const STREAM_DETAIL_PATTERN = /^\/(?:v1\/)?streams\/\d+(?:\/events|\/schedule)?$/;

/**
 * Determines which rate limit group a request belongs to based on its path.
 */
export function classifyRoute(pathname: string): RouteGroup {
  if (pathname.includes("/summary")) {
    return "summary";
  }
  if (LIST_PATHS.has(pathname)) {
    return "list";
  }
  if (STREAM_UPDATES_PATTERN.test(pathname)) {
    return "updates";
  }
  if (STREAM_DETAIL_PATTERN.test(pathname)) {
    return "detail";
  }
  return "default";
}

function extractPathname(rawUrl: string | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  const queryIndex = rawUrl.indexOf("?");
  const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  return pathname.length > 0 ? pathname : null;
}

function isBypassedPath(pathname: string | null): boolean {
  return pathname === null || BYPASS_EXACT_PATHS.has(pathname);
}

function isAllowlistedAddress(ip: string, allowlist: readonly string[]): boolean {
  return allowlist.includes(ip);
}

function hasActiveWindow(state: ClientState, now: number): boolean {
  for (const window of state.values()) {
    if (window.resetAt > now) {
      return true;
    }
  }
  return false;
}

function evictClientsIfNeeded(
  clientStates: Map<string, ClientState>,
  maxTrackedClients: number,
  now: number,
): void {
  const cap = Math.max(1, maxTrackedClients);
  if (clientStates.size < cap) {
    return;
  }

  for (const [ip, state] of clientStates) {
    if (!hasActiveWindow(state, now)) {
      clientStates.delete(ip);
    }
  }

  while (clientStates.size >= cap) {
    const oldestIp = clientStates.keys().next().value;
    if (oldestIp === undefined) {
      break;
    }
    clientStates.delete(oldestIp);
  }
}

function getOrCreateClientState(
  clientStates: Map<string, ClientState>,
  ip: string,
  maxTrackedClients: number,
  now: number,
): ClientState {
  const existing = clientStates.get(ip);
  if (existing) {
    // Refresh insertion order so recently active clients are evicted last.
    clientStates.delete(ip);
    clientStates.set(ip, existing);
    return existing;
  }

  evictClientsIfNeeded(clientStates, maxTrackedClients, now);
  const created: ClientState = new Map();
  clientStates.set(ip, created);
  return created;
}

function getOrResetWindow(
  clientState: ClientState,
  group: RouteGroup,
  limits: RouteGroupLimits,
  now: number,
): ClientWindow {
  const current = clientState.get(group);
  if (!current || current.resetAt <= now) {
    const next: ClientWindow = { requests: 0, resetAt: now + limits.windowMs };
    clientState.set(group, next);
    return next;
  }
  return current;
}

/**
 * Creates a rate limiter hook for Fastify that enforces per-group limits.
 */
export function createRateLimiterHook(config: RateLimiterConfig) {
  const clientStates = new Map<string, ClientState>();

  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const now = Date.now();
    const pathname = extractPathname(request.raw.url);

    if (isBypassedPath(pathname)) {
      return;
    }

    if (config.allowlist.length > 0 && isAllowlistedAddress(request.ip, config.allowlist)) {
      return;
    }

    const group = classifyRoute(pathname ?? "/");
    const limits = config.groups[group];
    const clientState = getOrCreateClientState(
      clientStates,
      rateLimitClientKey(request.ip, config.ipv6PrefixLength ?? DEFAULT_IPV6_PREFIX_LENGTH),
      config.maxTrackedClients,
      now,
    );
    const window = getOrResetWindow(clientState, group, limits, now);

    // Get or initialize client state
    let clientState = clientStates.get(request.ip);
    if (!clientState) {
      // Evict the least recently used client if we've hit the tracking limit.
      // Map iteration order is maintained as an LRU queue, so this is O(1).
      if (clientStates.size >= config.maxTrackedClients) {
        const leastRecentlyUsedIp = clientStates.keys().next().value;
        if (leastRecentlyUsedIp !== undefined) {
          clientStates.delete(leastRecentlyUsedIp);
        }
      }
      clientState = new Map();
      clientStates.set(request.ip, clientState);
    } else {
      // Refresh the client's position on every request, including rejected
      // requests, so active clients are not evicted ahead of idle clients.
      clientStates.delete(request.ip);
      clientStates.set(request.ip, clientState);
    }

    // Get or initialize the window for this group
    let window = clientState.get(group);
    if (!window || window.resetAt <= now) {
      window = { requests: 0, resetAt: now + limits.windowMs };
      clientState.set(group, window);
    }

    // Check if limit is exceeded
    if (window.requests >= limits.max) {
      const retryAfter = Math.max(1, Math.ceil((window.resetAt - now) / 1000));
      rateLimitedTotal.inc({ group });
      return reply
        .header("Retry-After", String(retryAfter))
        .status(429)
        .send({
          code: errorCodeForStatus(429),
          error: "rate limit exceeded",
          group,
          requestId: request.id,
        });
    }

    window.requests += 1;
  };
}