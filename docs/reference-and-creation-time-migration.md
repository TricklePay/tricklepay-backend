# Client Migration Guide: `reference`, `chainCreatedAt`, and History Events

This guide covers the non-breaking additions to stream responses and stream event history.

## 1. Stream View (`GET /v1/streams` and `GET /v1/streams/:id`)

Streams now include `reference` (optional string/bytes reference attached at creation) and `chainCreatedAt` (on-chain ledger close timestamp in seconds).

### Before

```json
{
  "id": "42",
  "sender": "G...",
  "recipient": "G...",
  "token": "C...",
  "deposit": "10000000"
}
```

### After

```json
{
  "id": "42",
  "sender": "G...",
  "recipient": "G...",
  "token": "C...",
  "deposit": "10000000",
  "reference": "invoice-2026-042",
  "chainCreatedAt": 1760000000
}
```

## 2. Stream History Events (`GET /v1/streams/:id/events`)

History responses may include additional event kinds emitted by newer contract versions (such as top-ups, rate updates, and reference updates). Clients should handle unknown or newly added `kind` values gracefully rather than switching exhaustively without a default branch.

## 3. Null Values for Pre-Migration Rows & Backfill

Rows indexed before the database migration and indexer update have `null` for `reference` and `chainCreatedAt` until backfilled.

- Clients must treat both `reference` and `chainCreatedAt` as nullable (`string | null` and `number | null`).
- To backfill historical rows, replay the affected ledger range using the indexer replay CLI (`npm run replay-failed-events`) or re-index from the contract's deployment ledger.
