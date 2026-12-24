# Rate Limiting

The TricklePay backend implements per-route-group rate limiting to protect the service from abuse and ensure fair resource allocation. Different endpoint groups have different limits based on their computational cost.

## Overview

Rate limits are enforced per client IP address using a fixed-window algorithm. Each route group maintains its own independent bucket, so exhausting the limit on expensive endpoints does not affect your ability to call cheaper ones.

## Route Groups

Requests are classified into five groups based on their path:

| Group | Description | Example Endpoints |
|-------|-------------|-------------------|
| **detail** | Single resource reads (cheap) | `GET /v1/streams/:id`, `GET /v1/streams/:id/events`, `GET /v1/streams/:id/schedule` |
| **list** | Paginated list endpoints (moderate) | `GET /v1/streams`, `GET /v1/tokens` |
| **summary** | Aggregation and summary endpoints (expensive) | `GET /v1/streams/summary`, `GET /v1/accounts/:address/summary` |
| **updates** | Stream update subscriptions (SSE connection attempts) | `GET /v1/streams/:id/updates` |
| **default** | All other endpoints | `GET /v1/`, `GET /v1/status`, `POST /admin/replay` |

### What counts toward each group

The request path is matched once, before the route handler runs, and the
request is charged to exactly **one** group. The query string is ignored.
The rules match [`classifyRoute`](../src/rate-limiter.ts):

| Group | Paths that use this bucket |
|-------|----------------------------|
| **summary** | Any path containing `/summary` — for example `/streams/summary`, `/v1/streams/summary`, `/accounts/:address/summary`, and `/v1/accounts/:address/summary`. This check runs first, so a summary path always uses this bucket. |
| **list** | Exactly `/streams`, `/v1/streams`, `/tokens`, or `/v1/tokens`. |
| **updates** | `/(v1/)streams/<digits>/updates`. The id must be a decimal number. |
| **detail** | `/(v1/)streams/<digits>`, optionally followed by `/events` or `/schedule`. The id must be a decimal number. |
| **default** | Every other path, including `/status`, `/admin/replay`, and the index route. |

Two consequences worth noting:

- **SSE subscriptions have their own bucket.** Every `GET /streams/:id/updates`
  request is a connection attempt and is charged to the `updates` group, so a
  client that reconnects in a loop is throttled on its own and does not
  consume the default group's budget for ordinary requests.
- **Every request that reaches a handler consumes a slot in its group.** The
  counter is incremented before the handler runs, so a later `400` or `404`
  still counts. Once a group is exhausted, further requests in that window are
  rejected with `429` and do not increment the counter again.

The health, readiness, and metrics paths listed under
[Exempt Endpoints](#exempt-endpoints) never consume any bucket.

## Default Limits

The default rate limits per group (per IP, per window):

| Group | Requests | Window | Environment Variables |
|-------|----------|--------|----------------------|
| **detail** | 200 | 60 seconds | `RATE_LIMIT_DETAIL_MAX`, `RATE_LIMIT_DETAIL_WINDOW_MS` |
| **list** | 50 | 60 seconds | `RATE_LIMIT_LIST_MAX`, `RATE_LIMIT_LIST_WINDOW_MS` |
| **summary** | 20 | 60 seconds | `RATE_LIMIT_SUMMARY_MAX`, `RATE_LIMIT_SUMMARY_WINDOW_MS` |
| **updates** | 10 | 60 seconds | `RATE_LIMIT_UPDATES_MAX`, `RATE_LIMIT_UPDATES_WINDOW_MS` |
| **default** | 100 | 60 seconds | `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS` |

## Exempt Endpoints

The following endpoints are **never rate limited** to ensure liveness and observability remain available:

- `GET /health`, `GET /v1/health` — Liveness check
- `GET /ready`, `GET /v1/ready` — Readiness check
- `GET /metrics`, `GET /v1/metrics` — Prometheus metrics

## Configuration

All maximum and window values must be positive integers; a zero, negative, or
non-numeric value fails startup with an error naming the variable.

### Setting Custom Limits

Add environment variables to your `.env` file or export them:

```bash
# Detail endpoints (single stream reads)
RATE_LIMIT_DETAIL_MAX=300
RATE_LIMIT_DETAIL_WINDOW_MS=60000

# List endpoints (paginated queries)
RATE_LIMIT_LIST_MAX=75
RATE_LIMIT_LIST_WINDOW_MS=60000

# Summary endpoints (expensive aggregations)
RATE_LIMIT_SUMMARY_MAX=10
RATE_LIMIT_SUMMARY_WINDOW_MS=60000

# Stream update subscriptions (SSE connection attempts)
RATE_LIMIT_UPDATES_MAX=5
RATE_LIMIT_UPDATES_WINDOW_MS=60000

# Default bucket (everything else)
RATE_LIMIT_MAX=150
RATE_LIMIT_WINDOW_MS=60000
```

### Allowlist

You can exempt specific IP addresses from rate limiting entirely:

```bash
# Comma-separated list of IP addresses
RATE_LIMIT_ALLOWLIST=10.0.0.1,10.0.0.2,192.168.1.0/24
```

Allowlisted addresses bypass all rate limit checks.

### IPv6 clients are counted per prefix

A single IPv6 subscriber usually controls a whole `/64` (18 quintillion
addresses) and can send every request from a different one. If the limiter
counted each IPv6 address separately, such a client would never reach a limit.

The limiter therefore counts IPv6 clients by their network prefix:

- An IPv6 address is reduced to its first `RATE_LIMIT_IPV6_PREFIX` bits
  (default `64`), and every address in that network shares one set of buckets.
  `2001:db8:1:2::10` and `2001:db8:1:2:ffff::1` are the same client;
  `2001:db8:1:3::10` is a different one.
- IPv4 addresses are counted per address, as before.
- IPv4-mapped IPv6 addresses (`::ffff:203.0.113.7`, which is how a dual-stack
  listener can report an IPv4 client) are counted per address too, so an IPv4
  client is never grouped with others.

```bash
# Count IPv6 clients per /56 instead (a common allocation for home networks).
RATE_LIMIT_IPV6_PREFIX=56
```

The value must be between `1` and `128`; anything else fails startup. A smaller
prefix groups more addresses together (stricter, but more likely to put
unrelated users behind one budget); `128` restores per-address counting.

The allowlist is still matched against the full client address, and behind a
reverse proxy the client address is the one resolved through
`TRUSTED_PROXIES`, so configure that first.

## Rate Limit Response

When a rate limit is exceeded, the API returns:

**Status Code:** `429 Too Many Requests`

**Headers:**
- `Retry-After`: Seconds until the window resets

**Response Body:**
```json
{
  "code": "RATE_LIMITED",
  "error": "rate limit exceeded",
  "group": "summary",
  "requestId": "req-1234"
}
```

The `group` field identifies which rate limit bucket was exceeded, helping clients understand which endpoint category to throttle.

### Retry-After behaviour per group

`Retry-After` is derived from the **exceeded group's own fixed window**, not
from a global timer. It is the number of seconds remaining until that bucket
resets, rounded up and never below `1`. The header is exposed to browsers via
CORS, and the body's `group` field always names the same bucket.

| Group | Body `group` | Window that governs `Retry-After` |
|-------|--------------|-----------------------------------|
| **detail** | `detail` | `RATE_LIMIT_DETAIL_WINDOW_MS` |
| **list** | `list` | `RATE_LIMIT_LIST_WINDOW_MS` |
| **summary** | `summary` | `RATE_LIMIT_SUMMARY_WINDOW_MS` |
| **updates** | `updates` | `RATE_LIMIT_UPDATES_WINDOW_MS` |
| **default** | `default` | `RATE_LIMIT_WINDOW_MS` |

Because each group has an independent window, a `429` on `summary` does not
imply that `detail` or `list` are also exhausted. Clients should back off only
for the group named in the response and retry after the advertised delay.

Example: with a 60-second summary window, exhausting the limit at `t=0` and
retrying at `t=12.1` seconds returns `Retry-After: 48`; `t=59.5` returns
`Retry-After: 1`; at `t=60` the window has reset and the request succeeds.

## Fixed Window Algorithm

Each route group uses a fixed-window counter:

1. When a client makes their first request, a window opens for that group
2. The window lasts for the configured duration (e.g., 60 seconds)
3. Each request increments the counter for that group
4. When the limit is reached, further requests return `429`
5. When the window expires, the counter resets to zero

**Important:** Windows are **per-IP, per-group**. A client can have up to 4 active windows simultaneously (one for each group).

## Example Scenarios

### Scenario 1: Detail vs. Summary

A client makes:
- 150 requests to `GET /v1/streams/:id` (detail group)
- 15 requests to `GET /v1/streams/summary` (summary group)

**Result:**
- Detail requests: 150/200 consumed, still within limit
- Summary requests: 15/20 consumed, still within limit
- Both succeed because each group has its own bucket

### Scenario 2: Summary Exhaustion

A client makes:
- 25 requests to `GET /v1/streams/summary` (summary group limit: 20)

**Result:**
- First 20 requests succeed
- Requests 21-25 return `429 Too Many Requests` with `group: "summary"`
- Detail and list requests are unaffected and can still be made

### Scenario 3: Multiple Groups

A client exhausts the summary limit (20/20), then makes:
- `GET /v1/streams` → Succeeds (list group: 1/50)
- `GET /v1/streams/:id` → Succeeds (detail group: 1/200)
- `GET /v1/streams/summary` → Fails with `429` (summary group: 20/20)

## Monitoring

Rate limit metrics are exposed at `/metrics`:

```promql
# Rate limit rejections by group
rate(tricklepay_http_requests_total{status="429"}[5m])
```

Check the `group` label in 429 response bodies to identify which endpoints are being throttled.

## Best Practices

1. **Use detail endpoints when possible**: They have the highest limits (200/min by default)
2. **Cache summary results**: Summary endpoints are expensive and have low limits (20/min)
3. **Implement exponential backoff**: When you receive a `429`, honor the `Retry-After` header
4. **Distribute load**: If you need high throughput, use multiple client IPs or request an allowlist entry
5. **Monitor your usage**: Track `429` responses and adjust your request patterns accordingly

## Troubleshooting

### Issue: Getting 429 on summary endpoints

**Cause:** Summary endpoints perform database aggregations and are limited to 20 requests/minute by default.

**Solutions:**
- Cache the results client-side
- Reduce polling frequency
- Use more specific queries (filter by sender/recipient/token)
- Request a higher limit via `RATE_LIMIT_SUMMARY_MAX`

### Issue: Getting 429 on list endpoints

**Cause:** List endpoints have moderate limits (50/min default).

**Solutions:**
- Use cursor-based pagination instead of polling
- Increase page size with the `limit` parameter (up to 100)
- Use the `fields` parameter to reduce payload size
- Request a higher limit via `RATE_LIMIT_LIST_MAX`

## Further Reading

- [Configuration Documentation](../README.md#configuration)
- [API Error Codes](api-error-codes.md)
- [Request Size Limits](request-size-limits.md)
