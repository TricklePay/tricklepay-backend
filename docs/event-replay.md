# Event Replay Guide

The event replay command (`src/indexer/replay.ts`) is an operator recovery tool used to reprocess contract events that failed to decode or apply during indexer operation.

## What It Does

When the indexer encounters an event that cannot be decoded or applied to PostgreSQL, it records a row in the `FailedEvent` table and advances the cursor so the rest of the stream is not blocked.

The replay tool provides a targeted, out-of-band mechanism to retry those failed events:

1. **Loads Unresolved Failures**: Reads a batch of unresolved records from the `FailedEvent` table (`listFailedEvents`), rotating by `lastFailedAt ASC, ledger ASC, eventId ASC` up to the configured batch limit (default 20), then sorts that batch by `eventId ASC` so recovered events for a stream are applied in chain order.
2. **Refetches On-Chain Events**: Queries the Soroban RPC starting at the event's ledger (`findEventForRetry`) to retrieve the original raw contract event by its unique `eventId`.
3. **Decodes the Event**: Decodes the raw contract event into a typed `StreamEvent` payload (`decodeEvent`).
4. **Applies State Updates**: Executes `applyEvent` inside a Prisma database transaction to apply the event deltas to the `Stream` table. An event older than the stream's recorded `lastEventId` is skipped rather than replayed over newer state.
5. **Resolves or Updates Failure Records**: Updates the status in PostgreSQL based on the outcome of the retry attempt.

## When to Use It

Operators should run the replay command when:

- **Recovering from Transient Failures**: Downstream database hiccups, network blips, or temporary RPC timeouts may cause individual events to fail and be logged in `FailedEvent`. Once the underlying infrastructure is healthy, operators can replay them.
- **Recovering from Bug Fixes**: If an event failed due to an unhandled contract edge case or a bug in decoding/applying logic, deploy the fix and then run the replay tool to process the backlog of stuck events.
- **Verifying Recovery (Dry Run)**: Before modifying production database state, operators can simulate the replay to inspect which events will succeed or fail.
- **Avoiding Full Chain Backfills**: Because replay selectively re-applies only the failed events, there is no need to reset indexer state or re-index millions of historical ledgers.

## How to Run It

The replay tool can be invoked in two ways:

1. **Via the Admin API Endpoint** (`POST /admin/replay`): Available when `ADMIN_TOKEN` is configured. See the Admin Endpoints section below.
2. **Via the CLI**: Run `npm run replay-failed-events` or directly via `tsx`.

### Admin API Endpoint

When `ADMIN_TOKEN` is set, the service registers `POST /admin/replay` for triggering replays remotely. This allows operators to trigger replays from orchestration tools without shell access.

**Endpoint**: `POST /admin/replay`

**Authentication**: Requires `Authorization: Bearer <ADMIN_TOKEN>` header

When `ADMIN_TOKEN` is unset or empty, the endpoint is **not registered at
all**. A request to `POST /admin/replay` then returns `404 NOT_FOUND` (there is
no route) rather than `401 Unauthorized`; there is no unauthenticated variant.
The route is published in the OpenAPI document under the `admin` tag and uses
the shared `bearerAuth` security scheme.

**Request Body** (optional):
```json
{
  "limit": 20,
  "dryRun": false
}
```

- `limit` (integer, 1-1000): Maximum number of failed events to retry. Default: 20.
- `dryRun` (boolean): When true, simulates replay without modifying the database. Default: false.

**Response** (200 OK):
```json
{
  "attempted": 5,
  "succeeded": 4,
  "skipped": 1,
  "failed": 0,
  "dryRun": false
}
```

The response fields are:

| Field | Type | Meaning |
| --- | --- | --- |
| `attempted` | integer | Failed events selected for this run. |
| `succeeded` | integer | Events applied (or that would be applied in a dry run). |
| `failed` | integer | Events that failed again and remain recorded. |
| `dryRun` | boolean | Whether the run changed the database. `false` for a real replay. |

**Status codes**:

| Status | When |
| --- | --- |
| `200` | Replay finished; the body is the summary above. |
| `401` | The `Authorization` header is missing, malformed, or does not match `ADMIN_TOKEN`. |
| `404` | `ADMIN_TOKEN` is unset, so the route is not registered. |
| `409` | Another replay is already running. |
| `429` | The caller exceeded the default rate-limit group. |
| `500` | The replay run could not complete. |

**Concurrency**: Only one replay can run at a time. Concurrent requests receive `409 Conflict`.

**Example**:
```bash
curl -X POST http://localhost:3000/admin/replay \
  -H "Authorization: Bearer your-admin-token" \
  -H "Content-Type: application/json" \
  -d '{"limit": 50, "dryRun": false}'
```

### CLI Execution

The replay tool can be invoked through `npm run replay-failed-events` or directly via `tsx`.

### Basic Execution

Process the default batch of 20 failed events:

```bash
npm run replay-failed-events
```

### Machine-Readable Output

Pass `--json` to receive a single JSON line on stdout instead of pino log output. Useful for cron jobs and CI scripts:

```bash
npm run replay-failed-events -- --json
# => {"attempted":5,"succeeded":4,"skipped":1,"failed":0,"dryRun":false}
```

### Dry-Run Mode

Simulate event refetching and application without modifying the database or removing failure records:

```bash
npm run replay-failed-events -- --dry-run
```

In dry-run mode, the script logs whether each event would be applied (`dry-run: would replay failed event`) or kept (`dry-run: would keep failed event record`), and outputs a summary without altering `Stream` or `FailedEvent` tables.

### Custom Batch Limit

Limit the number of failed events processed in a single run (useful for controlled rollout or high-volume backlogs):

```bash
# Process up to 50 failed events
npm run replay-failed-events -- --limit=50

# Dry-run with a custom limit
npm run replay-failed-events -- --dry-run --limit=50
```

### Direct Invocation via TSX

```bash
npx tsx src/indexer/replay.ts --dry-run --limit=20
```

### Replay a Single Event by ID

When you have diagnosed and fixed the cause for one specific failed event, you can replay just that event by its on-chain `eventId`:

```bash
npm run replay-failed-events -- --event-id=0241383411213664256-0000000001
```

With dry-run to preview the outcome first:

```bash
npm run replay-failed-events -- --event-id=0241383411213664256-0000000001 --dry-run
```

With machine-readable output:

```bash
npm run replay-failed-events -- --event-id=0241383411213664256-0000000001 --json
```

If the id is not present in the `FailedEvent` table, the command exits with a non-zero exit code and prints a clear error message:

```
event 0241383411213664256-0000000001 not found in failed events table
```

The `outcome` field in the JSON output will be one of:
- `succeeded` — the event was found and applied (or would be in dry-run mode).
- `skipped` — the event was found but is older than the stream's last applied event; the stale failure row is cleared without changing state.
- `not-found-in-db` — no row with that id exists; exits non-zero.
- `not-found-on-chain` — the row exists but the event could not be fetched from the RPC; exits non-zero.
- `failed` — the event was found on chain but could not be applied; exits non-zero.

## What Happens to the Failure Record Afterward

The lifecycle of each `FailedEvent` row depends on the outcome of the replay:

- **On Success (`applied`, `duplicate`, or `reconciled`)**:
  - The event was successfully applied to the database.
  - The replay script calls `clearFailedEvent({ eventId: event.id }, tx)` within the transaction.
  - The row is **permanently deleted** from the `FailedEvent` table (`deleteMany({ where: { eventId } })`).
  - The failure is marked resolved and will no longer appear in operator queries or `/status` metrics.

- **On Skipped (`stale`)**:
  - The event is older than the stream's `lastEventId`, so applying it would roll state backwards.
  - The row is cleared inside the apply transaction and the outcome is counted under `skipped` rather than `succeeded` or `failed`.

- **On Failure (Event Missing or Apply Error)**:
  - If the event could not be found on-chain or threw an exception during `applyEvent`:
  - The failure record is **retained and updated in place** via `recordFailedEvent`.
  - `failureCount` is incremented by 1.
  - `error` is updated with the latest error message and stack details.
  - `lastFailedAt` is updated to the current timestamp.
  - The row remains in `FailedEvent` for further operator inspection.

- **In Dry-Run Mode**:
  - Neither `clearFailedEvent` nor `recordFailedEvent` mutates the database.
  - Failure rows in `FailedEvent` remain untouched.

Bulk replay reports `attempted`, `succeeded`, `skipped`, and `failed` counts (plus `dryRun`) in both JSON and text output; single-event replay reports one `outcome` per event.

`failureCount` counts every indexing or replay failure for the event; it is not
the number of distinct indexing incidents. Replay failures also update
`lastFailedAt`, and candidates are ordered by that timestamp so repeatedly
unreplayable rows rotate behind newer failures. Operators can additionally use
`--after-ledger` to continue from a later ledger.
