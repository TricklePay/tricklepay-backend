# Architecture Overview

The TricklePay backend is a single Node.js process that runs two cooperating
halves: an **indexer poller** that mirrors on-chain stream state into
PostgreSQL, and a **Fastify read API** that serves that mirror over HTTP. Both
share one Prisma client and one in-process event bus, so an event applied by
the poller becomes visible to API readers immediately and to Server-Sent Events
(SSE) subscribers without a second database query from the client. The diagram
below shows the five core components and how they connect.

```mermaid
flowchart LR
    subgraph Chain["Stellar / Soroban"]
        RPC["Soroban RPC"]
    end

    subgraph Process["TricklePay service (single Node.js process)"]
        Poller["Poller<br/>(src/indexer/poller.ts)"]
        Apply["applyEvent<br/>(src/indexer/apply.ts)"]
        Bus["StreamEventBus<br/>(src/event-bus.ts)"]
        SSE["SSE route<br/>(src/routes/stream-updates.ts)"]
        Routes["Read API routes<br/>(src/routes/**)"]
        Repos["Repositories<br/>(src/repositories/**)"]
    end

    subgraph DB["PostgreSQL (Prisma)"]
        Stream[("Stream")]
        IndexedEvent[("IndexedEvent")]
        FailedEvent[("FailedEvent")]
        IndexerState[("IndexerState")]
    end

    Client["API clients"]
    Prometheus["Prometheus scraper"]
    SseClient["SSE subscribers"]

    RPC -->|"getEvents pages"| Poller
    Poller -->|"decodeEvent"| Apply
    Poller -->|"append decoded event"| IndexedEvent
    Poller -->|"record / clear failures"| FailedEvent
    Poller -->|"save cursor, lastLedger, chainLedger"| IndexerState
    Apply -->|"insert / update in transaction"| Stream
    Apply -.->|"get_stream reconciliation"| RPC
    Poller -->|"emitStreamUpdate after commit"| Bus
    Bus -->|"subscribe per stream or stream:*"| SSE
    SSE --> SseClient
    Client --> Routes
    Prometheus --> Routes
    Routes --> Repos
    Repos --> Stream
    Repos --> IndexedEvent
    Repos --> IndexerState
    Repos --> FailedEvent
```

## Poller

The poller ([`src/indexer/poller.ts`](../src/indexer/poller.ts)) is the only
component that writes to the chain-facing tables. It starts from a saved RPC
cursor, a configured `INDEXER_START_LEDGER`, or the chain head, then loops:
fetch an event page from Soroban RPC, decode each event, apply it in a
transaction, and save the page's cursor, `lastLedger`, and `chainLedger` in
`IndexerState`. A full page is drained immediately up to
`INDEXER_MAX_PAGES_PER_TICK`, and consecutive RPC failures trigger exponential
backoff. A malformed event or a failed apply is recorded in `FailedEvent` and
skipped so one bad event cannot hold the cursor hostage. The loop never crashes
the process on a transient error. For the exact step order see
[poll-tick-sequence.md](poll-tick-sequence.md), and for pacing and recovery
see [indexer-retry-backoff.md](indexer-retry-backoff.md) and
[indexer-failure-policy.md](indexer-failure-policy.md).

## Stream table

`Stream` ([`prisma/schema.prisma`](../prisma/schema.prisma)) stores the current
state of every stream as last seen on-chain, keyed by `streamId`. The
`applyEvent` step ([`src/indexer/apply.ts`](../src/indexer/apply.ts)) inserts a
row on `created`, applies deltas on `withdrawn` and `cancelled`, and uses
`lastEventId` so replaying an event is idempotent. When a delta arrives for a
stream missing locally, it reconciles by reading `get_stream` once and storing
the whole row. Only stored fields live in this table; figures such as `vested`,
`withdrawable`, `locked`, `progress`, and `status` are computed per request
from these columns and the current time, as explained in
[derived-figures.md](derived-figures.md) and
[database-schema.md](database-schema.md#1-stream).

## Event table (`IndexedEvent`)

`IndexedEvent` is the append-only log of every decoded contract event,
identified by the RPC's `TOID-index` `eventId`. The poller writes a row for
each decoded event before applying it, keeping the full payload and ledger
context even if the apply step later fails or the stream row is deleted. It
backs the stream history endpoint (`GET /streams/:id/events`) and gives
operators an immutable audit trail for incident review and drift
investigation. See [database-schema.md](database-schema.md#2-indexedevent) and
[debugging-a-stream.md](debugging-a-stream.md).

## Event bus

`StreamEventBus` ([`src/event-bus.ts`](../src/event-bus.ts)) is an in-process
`EventEmitter`. After an event is applied and its transaction commits, the
poller emits a `StreamUpdateEvent` on both `stream:<id>` and `stream:*`. The
SSE route ([`src/routes/stream-updates.ts`](../src/routes/stream-updates.ts))
subscribes through the bus to push updated stream views to clients, with
connection limits, heartbeats, and graceful timeout handling. Because the bus
is memory-only, subscribers reconnect and catch up through the regular read
API after a restart; see
[sse-limits](../src/lib/sse-limits.ts) and the SSE endpoint reference in the
[README](../README.md#api).

## Routes

The HTTP API ([`src/server.ts`](../src/server.ts) and
[`src/routes/streams.ts`](../src/routes/streams.ts)) is registered twice: under
`/v1` as the stable versioned API and at the root for backwards-compatible
aliases. Stream, account-summary, token, schedule, and event-history routes
validate query parameters against JSON schemas, read through the repository
layer ([`src/repositories/streams.ts`](../src/repositories/streams.ts)), and
compute derived figures in
[`src/lib/stream-view.ts`](../src/lib/stream-view.ts). Cross-cutting hooks add
request IDs, security headers, CORS, compression, rate limiting per route
group, response ETags, error codes, and Prometheus metrics; `/health`, `/ready`,
`/status`, and `/metrics` expose liveness, readiness, indexer position, and
metrics. Detailed references: [request-lifecycle.md](request-lifecycle.md),
[rate-limiting.md](rate-limiting.md), [response-headers.md](response-headers.md),
[endpoint-failure-modes.md](endpoint-failure-modes.md), and
[database-schema.md](database-schema.md).

## Supporting tables

Two more tables complete the picture. `FailedEvent` records malformed or
unapplied events by `eventId` until an operator replays them with
`npm run replay-failed-events`; see [event-replay.md](event-replay.md) and
[failed-events-retention.md](failed-events-retention.md). `IndexerState` is a
single row holding the RPC `cursor`, the highest applied `lastLedger`, and the
last observed `chainLedger`; the difference between the last two is the lag
reported by `/status` and metrics, explained in [indexer-lag.md](indexer-lag.md).
The complete column and index reference is in
[database-schema.md](database-schema.md) and [DATABASE.md](DATABASE.md).
