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

import type { FastifyRequest, FastifyReply } from "fastify";
import { errorCodeForStatus } from "./error-redaction.js";
import { sendError } from "./lib/response.js";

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
      request.ip,
      config.maxTrackedClients,
      now,
    );
    const window = getOrResetWindow(clientState, group, limits, now);

    if (window.requests >= limits.max) {
      const retryAfter = Math.max(1, Math.ceil((window.resetAt - now) / 1000));
      void reply.header("Retry-After", String(retryAfter));
      sendError(reply, request, 429, errorCodeForStatus(429), "rate limit exceeded", {
        group,
      });
      return;
    }

    window.requests += 1;
  };
}