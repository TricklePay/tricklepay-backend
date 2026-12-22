# Repeated Query Parameters

Decision record for issue #519: what the API does when a query parameter appears
more than once, for example `?sender=A&sender=B`.

## Decision

Requests that repeat a query-parameter name are rejected with `400` and the
standard error body:

```json
{
  "code": "VALIDATION_ERROR",
  "error": "repeated query parameter: sender",
  "requestId": "8f0c2c1e-..."
}
```

The check applies to every route and is implemented as an `onRequest` hook in
[`src/server.ts`](../src/server.ts). It runs before the route handler, so no
database work happens for a rejected request.

## Context

The API parsed its query string with:

```ts
params.forEach((value, key) => { result[key] = value });
```

which silently keeps the **last** value of a repeated parameter. `?sender=A&sender=B`
therefore filtered by `B` and ignored `A`. Silent last-wins is a known source of
parameter-pollution bugs: the same URL can mean different things depending on
which layer (proxy, gateway, framework, application) reads it, and a client that
accidentally repeats a filter gets plausible-looking but wrong data.

## Alternatives considered

1. **Document last-wins and keep the behaviour.** Smallest change, no breaking
   risk. Rejected because the failure stays silent: a typo or duplicated
   parameter returns a valid-looking response for the wrong filter, and nothing
   in the response or logs tells the caller.
2. **Document first-wins.** Equally silent, and it changes existing behaviour
   without making mistakes any easier to notice.
3. **Accept arrays for repeated parameters.** The filters are semantically
   single-valued (a stream has one sender, one recipient, one token), so an array
   would either need per-field special cases or implicit "match any" semantics
   nobody asked for.
4. **Reject repeated parameters with `400`.** Chosen.

## Why reject

- Every supported filter is single-valued, so a repeat is always ambiguous or a
  mistake; there is no legitimate request to break.
- An explicit error makes the mistake visible at the call site instead of
  returning silently wrong data.
- It closes the parameter-pollution vector before any handler or database access,
  independent of how a proxy or client encoded the second occurrence.
- It is cheap: one pass over the already-parsed keys, with no I/O.

## Supported `GET /streams` Query Parameters

| Parameter | Type | Description |
|---|---|---|
| `ids` | `string` | Comma-separated list of stream IDs to fetch |
| `sender` | `string` | Filter by sender Stellar address |
| `recipient` | `string` | Filter by recipient Stellar address |
| `participant` | `string` | Filter where address is either sender or recipient |
| `token` | `string` | Filter by token contract address |
| `limit` | `string` | Page size limit |
| `offset` | `string` | Offset for offset-based pagination |
| `includeTotal` | `string` | Include total matching count in response |
| `cancelled` | `string` | Filter by cancellation state |
| `status` | `string` | Filter by stream status (`pending`, `streaming`, `completed`, `cancelled`) |
| `cursor` | `string` | Opaque cursor for keyset pagination |
| `minAmount` | `string` | Minimum deposit amount filter |
| `maxAmount` | `string` | Maximum deposit amount filter |
| `sort` | `string` | Sort field |
| `sortDirection` | `string` | Sort direction (`asc` or `desc`) |
| `fields` | `string` | Comma-separated projection of response fields |
| `format` | `string` | Output format (`json` or `csv`) |
| `reference` | `string` | Filter by stream reference string |
| `createdAfterLedger` | `string` | Filter streams created after ledger sequence |
| `createdBeforeLedger` | `string` | Filter streams created before ledger sequence |
| `startsAfter` | `string` | Filter streams starting after timestamp |
| `startsBefore` | `string` | Filter streams starting before timestamp |


## Trade-offs

- **Breaking change** for any client that relied on last-wins. This is a
  read-only public API and the rule is now documented, so the risk is small and
  the alternative is worse. Clients needing multiple addresses must issue
  separate requests (or extend the API deliberately, later).
- **Identical repeats are rejected too** (`?sender=A&sender=A`). Allowing those
  would add a special case with no real benefit; a repeat is still a client bug.
- **Unmatched paths still return `404`.** The check runs after routing, so a
  request to an unknown path with a repeated parameter reports the missing route
  rather than the query error. This is intentional: the route error is the more
  useful one.

## Behaviour details

- Comparison happens after percent-decoding, so `?sender=A&%73ender=B` is also
  rejected as a repeat of `sender`.
- The error uses the same `{ code, error, requestId }` shape as every other API
  failure, with `code: "VALIDATION_ERROR"` for the `400` status.
- An oversized query string (`QUERY_STRING_LIMIT`) is rejected the same way,
  with `400` and `"query string too long"`, rather than throwing during parsing.

## Tests

Covered in [`tests/routes/query-parameters.test.ts`](../tests/routes/query-parameters.test.ts):
duplicate values, identical duplicates, percent-encoded duplicates, a single
parameter still working, and the oversized-query case.

## Stream end time range

`GET /streams` (and `/v1/streams`) can return only the streams that end in a
time range, for example the streams ending this week:

| Parameter | Type | Meaning |
|-----------|------|---------|
| `endsAfter` | Unix seconds | Only streams whose `endTime` is strictly after this value. |
| `endsBefore` | Unix seconds | Only streams whose `endTime` is strictly before this value. |

```http
GET /v1/streams?endsAfter=1767225600&endsBefore=1767830400
```

- Both bounds are exclusive and either can be given alone. A range whose
  `endsAfter` is not below `endsBefore` matches no streams rather than failing.
- Values must be non-negative integers no larger than uint64; anything else
  (`-1`, `1.5`, `soon`, an ISO date) returns `400` with `"invalid endsAfter"`
  or `"invalid endsBefore"`, like the other filters.
- The range is applied in the database query, so `limit`, `cursor` paging and
  `includeTotal` all reflect the filtered set.
- It combines with every other filter, including `status`. For example
  `?status=streaming&endsBefore=1767830400` returns the streams that are still
  running and will end before that time; the status rule and the range are
  both applied.
- `endTime` is the stream's scheduled end. A cancelled stream keeps the end time
  it was created with, so add `status` or `cancelled=false` to leave cancelled
  streams out.

## Event history parameters

`GET /streams/:id/events` (and `/v1/streams/:id/events`) returns one stream's
indexed events in ascending chain order. Besides `limit` and `cursor` (see
[cursor-compatibility.md](cursor-compatibility.md)) it takes two parameters.
Each may appear once, like every other parameter.

| Parameter | Type | Default | Meaning |
|-----------|------|---------|---------|
| `kind` | `created`, `withdrawn`, `cancelled`, `topped_up` or `recipient_transferred` | all kinds | Return only events of this kind. Any other value returns `400` with `"invalid event kind"`. |
| `cumulative` | `true` or `false` | `false` | Add `cumulativeWithdrawn` to every event: the total amount withdrawn from the stream up to and including that event. Any other value returns `400`. |

### `kind`

```http
GET /v1/streams/42/events?kind=withdrawn
```

returns only the withdrawals of stream 42. The filter is applied in the
database, so paging with `cursor` walks the filtered history.

### `cumulative`

Without `cumulative`, each event carries its own `amount` and no running total:

```http
GET /v1/streams/42/events
```

```json
[
  { "eventId": "0000000123-0001", "kind": "created", "streamId": "42", "ledger": 1200, "amount": null },
  { "eventId": "0000000130-0002", "kind": "withdrawn", "streamId": "42", "ledger": 1300, "amount": "250" },
  { "eventId": "0000000141-0001", "kind": "withdrawn", "streamId": "42", "ledger": 1410, "amount": "100" }
]
```

With `cumulative=true`, every event also carries `cumulativeWithdrawn`, a
decimal string computed by the database over the stream's whole history:

```http
GET /v1/streams/42/events?cumulative=true
```

```json
[
  { "eventId": "0000000123-0001", "kind": "created", "streamId": "42", "ledger": 1200, "amount": null, "cumulativeWithdrawn": "0" },
  { "eventId": "0000000130-0002", "kind": "withdrawn", "streamId": "42", "ledger": 1300, "amount": "250", "cumulativeWithdrawn": "250" },
  { "eventId": "0000000141-0001", "kind": "withdrawn", "streamId": "42", "ledger": 1410, "amount": "100", "cumulativeWithdrawn": "350" }
]
```

(Other event fields are left out of the examples for brevity.)

- Events that are not withdrawals carry the total reached so far, so a client
  can read the withdrawn amount at any point of the history.
- The total is computed before the page is cut, so the first event of a later
  page (requested with `cursor`) still carries the correct running total.

### Using both

`kind` is applied before the running total is computed, so only events of that
kind are summed:

- `?kind=withdrawn&cumulative=true` returns the withdrawals with the same
  running totals as the unfiltered history. This is the cheapest way to chart
  how much has been withdrawn over time.
- With any other kind (for example `?kind=topped_up&cumulative=true`) there are
  no withdrawals to sum, so every `cumulativeWithdrawn` is `"0"`. Request the
  history without `kind` to see the total alongside those events.

## Related

The `cursor` query parameter is a separate compatibility surface. Cursors are
opaque and must be passed back verbatim; see
[cursor-compatibility.md](cursor-compatibility.md) for what an invalid or
pre-upgrade cursor returns.
