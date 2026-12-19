# Repairing Streams That Missed Contract Events

The indexer now handles `topped_up` and `recipient_transferred` contract
events: `topped_up` updates a stream's `totalAmount` and `endTime` (a top-up)
and `recipient_transferred` updates its `recipient`. Both events are written to
`IndexedEvent`, applied by `applyTopUp` / `applyRecipientTransfer`, and guarded
by `Stream.lastEventId` so re-applying the same event is idempotent. If a
delta arrives for a stream that is not stored at all, the reconcile path
(`orReconcile` in `src/indexer/apply.ts`) reads the full state from the
contract's `get_stream` and writes it with `upsertStream`.

Stream rows can still be stale if they were indexed by an older service
version that predated support for these events (unknown event names were
silently ignored by `decodeEvent`), or if a supported event was decoded but
failed to apply. In either case the database no longer matches the contract
until the row is repaired.

## Symptoms

**Missed `topped_up` event**

- `Stream.totalAmount` is lower than the contract's `total_amount` and/or
  `Stream.endTime` is earlier than the contract's `end_time`.
- Derived API figures (`vested`, `withdrawable`, `locked`, `progress`,
  `totalAmount`) are understated, and the stream can report `completed` (or
  complete vesting) earlier than it should.
- `/accounts/:address/summary` and `/tokens` totals omit the added amount.
- `Stream.lastEventId` / `Stream.updatedLedger` may be older than the
  `topped_up` event, or may be newer if a later event was applied after the
  top-up was skipped.

**Missed `recipient_transferred` event**

- `Stream.recipient` still holds the previous recipient.
- `GET /streams?recipient=<new-recipient>` omits the stream while queries for
  the old recipient still include it.
- `GET /accounts/:address/summary` credits the stream to the wrong address.

**Events that failed to apply**

- A row exists in `FailedEvent` with `kind` `topped_up` or
  `recipient_transferred` and an error message.
- An `IndexedEvent` row for the event exists with an `eventId` after
  `Stream.lastEventId`, meaning the event was logged but never folded into the
  stream row.

## Find suspect rows

Run these queries with `psql "$DATABASE_URL"` or any PostgreSQL client.

### Events logged but not applied

This finds events present in `IndexedEvent` that sort after the stream's
`lastEventId`:

```sql
SELECT s."streamId",
       s."lastEventId",
       s."updatedLedger",
       ie."eventId",
       ie."kind",
       ie."ledger"
FROM "Stream" s
JOIN "IndexedEvent" ie ON ie."streamId" = s."streamId"::text
WHERE ie."kind" IN ('topped_up', 'recipient_transferred')
  AND (s."lastEventId" IS NULL OR ie."eventId" > s."lastEventId")
ORDER BY ie."ledger" ASC, ie."eventId" ASC;
```

This catches gaps at the tail of the stream's history. If a later event such
as a withdrawal was applied after the missed top-up or transfer,
`Stream.lastEventId` has moved past the missed event and a pointer comparison
will not show it; use the state comparison below.

### Rows whose stored state disagrees with logged events

For each stream, compare the stored `recipient`, `totalAmount`, and `endTime`
with the latest logged `recipient_transferred` and `topped_up` values. Streams
cancelled after a top-up are excluded from the top-up comparison because a
cancellation intentionally freezes `totalAmount` and `endTime`.

```sql
WITH latest_transfer AS (
  SELECT DISTINCT ON (ie."streamId")
    ie."streamId",
    ie."eventId",
    ie."recipient" AS expected_recipient
  FROM "IndexedEvent" ie
  WHERE ie."kind" = 'recipient_transferred'
  ORDER BY ie."streamId", ie."eventId" DESC
),
latest_topup AS (
  SELECT DISTINCT ON (ie."streamId")
    ie."streamId",
    ie."eventId",
    ie."totalAmount" AS expected_total_amount,
    ie."endTime" AS expected_end_time
  FROM "IndexedEvent" ie
  WHERE ie."kind" = 'topped_up'
  ORDER BY ie."streamId", ie."eventId" DESC
)
SELECT s."streamId",
       s."recipient" AS stored_recipient,
       lt.expected_recipient,
       s."totalAmount" AS stored_total_amount,
       t.expected_total_amount,
       s."endTime" AS stored_end_time,
       t.expected_end_time,
       s."lastEventId"
FROM "Stream" s
LEFT JOIN latest_transfer lt ON lt."streamId" = s."streamId"::text
LEFT JOIN latest_topup t ON t."streamId" = s."streamId"::text
WHERE (lt.expected_recipient IS NOT NULL AND s."recipient" <> lt.expected_recipient)
   OR (
     s."cancelled" = false
     AND t.expected_total_amount IS NOT NULL
     AND (s."totalAmount" <> t.expected_total_amount OR s."endTime" <> t.expected_end_time)
   );
```

### Failed event records

```sql
SELECT "eventId", "kind", "streamId", "ledger", "txHash",
       "failureCount", "error", "lastFailedAt"
FROM "FailedEvent"
WHERE "kind" IN ('topped_up', 'recipient_transferred')
ORDER BY "ledger" ASC, "eventId" ASC;
```

### Rows skipped before support existed

Events silently ignored by an older indexer were never written to
`IndexedEvent` or `FailedEvent`, so neither query above can see them. To find
those rows, compare indexed state against the contract using the procedure in
[INDEXER_VERIFICATION.md](INDEXER_VERIFICATION.md); the verification CLI
design in [verification-cli-design.md](verification-cli-design.md) automates
the same field-by-field comparison when available. A mismatch in
`recipient`, `totalAmount`, or `endTime` after this point in history is the
signature of a missed top-up or transfer.

## Repair steps

1. **Stop the recurring cause first.** Confirm the running service includes
   support for `topped_up` and `recipient_transferred`, and resolve whatever
   made the event fail (the error in `FailedEvent` or the `event apply failed
   — skipping` log line). Replaying into the same failing condition only
   increments `failureCount`.

2. **Repair events recorded in `FailedEvent` with the replay tool.** The
   replay tool refetches the raw event from the contract, decodes it with the
   current handler, and applies it in a transaction; a successful replay also
   deletes the `FailedEvent` row. Preview first, then apply:

   ```bash
   npm run replay-failed-events -- --event-id=<eventId> --dry-run
   npm run replay-failed-events -- --event-id=<eventId>
   ```

   For a batch, preview and then replay a controlled number of rows:

   ```bash
   npm run replay-failed-events -- --dry-run --limit 20
   npm run replay-failed-events -- --limit 20
   ```

   See [event-replay.md](event-replay.md) for all replay options. Each replay
   of `topped_up` updates `totalAmount`, `endTime`, `updatedLedger`, and
   `lastEventId`; each replay of `recipient_transferred` updates `recipient`,
   `updatedLedger`, and `lastEventId`. The `lastEventId` guard means replaying
   an event that was already applied is a safe no-op.

3. **Reconcile verified stale rows that have no `FailedEvent` record.** When
   the event is only in `IndexedEvent` (or was never logged because of an
   older indexer) and the row is confirmed stale, use the reconcile path: read
   the stream's full current state from the contract with `fetchStream`
   (`src/chain/contract.ts`) and write it with `upsertStream`
   (`src/repositories/streams.ts`), the same path `orReconcile` uses. This
   overwrites `recipient`, `totalAmount`, `withdrawn`, schedule fields, and
   `cancelled` with authoritative on-chain values. Pass the ledger and
   `eventId` of the highest missed event (or the event that prompted the
   reconcile) so `lastEventId` records progress past the missed event. For a
   range of missed events, re-index the affected ledger range instead; replayed
   events are idempotent and older stream rows are refreshed from the chain.

   Do not hand-edit amounts in the `Stream` table from the event payload alone:
   a stream may have had later withdrawals or a cancellation, so only full
   contract state or the ordered events can produce the correct row.

4. **Verify the repair.** Re-run the suspect-row queries above; they should
   return none. Confirm `GET /streams/{id}` matches the contract and, for
   transfers, that `GET /streams?recipient=<new-recipient>` returns the stream.
   Confirm `/status` still advances and no new `FailedEvent` rows appear.

## Related documentation

- [debugging-a-stream.md](debugging-a-stream.md): Reconstruct a single
  stream's event history and detect gaps or over-counted balances.
- [event-replay.md](event-replay.md): Inspect, dry-run, and replay
  `FailedEvent` rows.
- [INDEXER_VERIFICATION.md](INDEXER_VERIFICATION.md): Compare indexed state
  with on-chain state.
- [database-schema.md](database-schema.md): Field reference for `Stream`,
  `IndexedEvent`, and `FailedEvent`.
