# Cursor Regression Runbook

Use this checklist when `indexerCursorRegressions` increments in Prometheus metrics or cursor regression warnings appear in logs.

## 1. Likely Causes

- **RPC provider switch or load-balanced failover:** Different Soroban RPC nodes may lag behind each other or return an earlier cursor/ledger window.
- **Transient RPC stale read or ledger reorg:** An upstream node temporarily serves a behind-tip response relative to the cursor persisted in PostgreSQL.
- **Manual database restore or out-of-band cursor edit:** Restoring an older database snapshot or running a backfill against a different network/contract ID.

## 2. Inspect the Saved Cursor and Metrics

Check the live indexer status and Prometheus counter:

```bash
curl -sS https://<service>/v1/status | jq '.indexer'
curl -sS https://<service>/v1/metrics | grep -E 'indexerCursorRegressions|tricklepay_indexer_lag_ledgers'
```

Query the saved cursor directly in PostgreSQL:

```sql
SELECT id, cursor, last_ledger, updated_at
FROM indexer_state
ORDER BY updated_at DESC;
```

Compare `last_ledger` and `cursor` against the RPC node's `getLatestLedger` response.

## 3. When to Wait vs. Reset Cursor vs. Replay

- **Wait (no action):** If a single regression spike came from a transient RPC failover and subsequent polls advance `cursor` normally, the indexer already skipped the regressed page safely.
- **Reset the cursor:** Only if the RPC endpoint was permanently switched to a new network/snapshot or the saved cursor is malformed/unrecognized by the current RPC node. Update `indexer_state` to a valid ledger/cursor before restarting the indexer.
- **Replay events:** If a regression or skipped window caused missed contract events, run `npm run replay-failed-events` or re-index from the last known-good ledger.
