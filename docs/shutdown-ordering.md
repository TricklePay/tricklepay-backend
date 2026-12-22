# Graceful Shutdown Ordering and Rationale

When the TricklePay backend process receives a termination signal (`SIGTERM` or `SIGINT`), it initiates a graceful shutdown sequence.

The sequence is strictly ordered in [`src/index.ts`](../src/index.ts) to guarantee zero data loss, prevent half-applied event pages, and ensure all in-flight HTTP requests complete cleanly.

---

## Shutdown Sequence

```
[Signal: SIGTERM / SIGINT]
       │
       ▼
1. poller.stop()          ───► Stop polling loop; finish active page & persist cursor
       │
       ▼
2. await app.close()      ───► a. preClose: end every open event stream (SSE) at once
       │                         b. Stop accepting new HTTP requests; drain in-flight requests
       │
       ▼
3. await disconnect()     ───► Drain and close Prisma database connection pool
       │
       ▼
4. process.exit(0)        ───► Process exits cleanly with code 0
```

---

## Step-by-Step Rationale

### Step 1: Stop the Indexer Poller (`poller.stop()`)
- **Action**: Signals the poller loop to stop initiating new poll ticks. If a poll tick is actively processing an event page, the poller is permitted to finish applying that page, execute database transactions, and persist the RPC cursor.
- **Why First?**: If the database or server were stopped before the poller, an active event batch would crash mid-transaction or fail cursor persistence, requiring re-indexing or reconciliation upon reboot.

### Step 2: Close the HTTP Server (`await app.close()`)
- **Action**: Instructs Fastify to close its listening sockets so no new incoming TCP connections are accepted. Fastify allows all active, in-flight HTTP requests to complete and send their responses to clients.
- **Open SSE streams**: `GET /streams/:id/updates` handlers stay open until the client disconnects, the idle timeout fires, or the process exits. `createShutdown` alone would have to wait for that timeout. The route plugin registers a `preClose` hook — which runs before Fastify calls `server.close()` — that ends every open event-stream response and closes its keep-alive socket, so `app.close()` resolves promptly even while viewers are connected. Clients observe the stream end and can reconnect to a healthy instance.
- **Why Second?**: Halting new traffic stops new database queries from being spawned, while allowing pending client queries to resolve against the database while it is still open.
- **Bound on the wait**: Only non-SSE in-flight requests can extend this step, and they remain bounded by `REQUEST_TIMEOUT_MS`.

### Step 3: Disconnect the Database Pool (`await disconnect()`)
- **Action**: Calls `prisma.$disconnect()` to gracefully drain all open connections in the PostgreSQL client pool.
- **Why Third?**: Because both the poller and the HTTP server have finished all active queries in steps 1 and 2, the connection pool can be terminated without cutting off running queries.

### Step 4: Clean Exit (`process.exit(0)`)
- **Action**: Terminates the Node.js runtime with exit code 0.

---

## Open Event Streams

`GET /streams/:id/updates` (and its `/v1` form) answers with a
`text/event-stream` response that stays open while the client watches the
stream; see [Stream Updates (Server-Sent Events)](stream-updates.md). Unlike
every other request it never finishes by itself, so shutdown ends it
explicitly.

**When:** at the very start of step 2. `app.close()` first runs the `preClose`
hook registered by the stream updates routes, before Fastify calls
`server.close()`. The poller has already stopped (step 1), so no new update can
be published to a stream that is about to close, and the database is still open
(step 3 has not started).

**How:** every open event-stream response is ended (the chunked response is
finished, so the client sees a clean end of stream rather than a reset) and its
keep-alive socket is closed. Streams that already ended but still hold an idle
keep-alive socket have that socket closed too. There is no grace period: a
stream is ended as soon as shutdown begins.

**Why at that point:**

- Fastify's `server.close()` waits for every open connection. An event stream
  would hold it until the idle timeout below, delaying shutdown by up to five
  minutes and likely past the orchestrator's kill deadline (Kubernetes sends
  `SIGKILL` 30 seconds after `SIGTERM` by default).
- Ending the streams before the listener closes lets the rest of step 2 drain
  only ordinary requests, which are bounded by `REQUEST_TIMEOUT_MS`.
- Clients get an ordinary end of stream, so `EventSource` reconnects on its own
  and a load balancer sends it to a healthy instance.

**Timeouts that apply to an event stream:**

| Situation | When the connection is dropped |
|-----------|--------------------------------|
| Shutdown | Immediately, in the `preClose` hook. |
| No update event for a while | After 5 minutes without an update (`DEFAULT_SSE_TIMEOUT_MS`); each update resets the timer, heartbeats do not. |
| Dead or unwritable client | On the first failed heartbeat; heartbeats are sent every 30 seconds (`DEFAULT_SSE_HEARTBEAT_INTERVAL_MS`). |

Outside of shutdown, the [Limits and lifecycle](stream-updates.md#limits-and-lifecycle)
section of the SSE documentation describes connection limits and these timers in
full.

## Behavior for In-Flight Requests

When a shutdown signal arrives:
1. **Open Event Streams**: Ended immediately, as described in [Open Event Streams](#open-event-streams).
2. **Existing In-Flight Requests**: Continue processing uninterrupted. Handlers read from the database, compute vesting views, and return their HTTP response headers/body before Fastify terminates the connection.
3. **New Incoming Requests**: Rejected at the TCP socket layer as the listener stops accepting connections, allowing reverse proxies (e.g. Nginx, Kubernetes ingress) to failover or retry against healthy sibling instances.
