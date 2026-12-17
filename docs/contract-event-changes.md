# Adding or Changing a Contract Event

The indexer in this repository mirrors events emitted by the stream contract in
[`TricklePay/tricklepay-contracts`](https://github.com/TricklePay/tricklepay-contracts).
When the contract adds an event or changes an event's fields, the backend needs
matching updates so indexed state stays complete. This guide lists the files to
touch and how to test the change.

The contract's authoritative interface is `docs/interface.txt` in the contracts
repository. A copy lives in
[`tests/fixtures/contract-interface.txt`](../tests/fixtures/contract-interface.txt)
with the commit it came from recorded in its header. A weekly workflow compares
the fixture against the contracts repository `main` and opens an issue when the
entry points or events (including topics and fields) differ.

## 1. Decoder

Start with [`src/chain/events.ts`](../src/chain/events.ts):

1. Add an interface for the event next to the existing event types. Extend the
   `StreamEvent` union with it, discriminated by `kind`.
2. Add the contract event name to the allow-list in `decodeEvent` (for example
   `name !== "topped_up"`). Names are the first topic of the on-chain event.
3. Add a `switch` case that reads every topic with `requireTopicString` and
   every value-map field with the matching helper (`requireBigInt`,
   `requireString`, `requireBoolean`, `requireBytes`). Validate token amounts
   with `validateAmount`.
4. Add decoder unit tests in
   [`tests/chain/events.test.ts`](../tests/chain/events.test.ts) and
   [`tests/chain/events-new.test.ts`](../tests/chain/events-new.test.ts).

## 2. Apply

Wire the decoded event into indexed state:

1. In [`src/indexer/apply.ts`](../src/indexer/apply.ts), add a handler to
   `eventHandlers` keyed by the event `kind`. Events that carry a delta call a
   repository mutation and fall back to `orReconcile` when the stream row is
   missing; events that carry a whole stream (like `created`) call
   `insertStream` directly.
2. In [`src/repositories/streams.ts`](../src/repositories/streams.ts), add or
   update the mutating repository function. Guard every write on the event id
   so replaying the same page of events is idempotent.
3. Add unit tests under [`tests/indexer/`](../tests/indexer/) covering a fresh
   apply, a duplicate event, and (where applicable) reconciliation.
4. If the event is persisted to the append-only audit log, update
   [`src/repositories/indexed-events.ts`](../src/repositories/indexed-events.ts).

## 3. Schema

If the new event adds data that the API or derived state needs:

1. Add or extend models and columns in
   [`prisma/schema.prisma`](../prisma/schema.prisma) (`Stream`, `IndexedEvent`,
   or both). Amounts are `Decimal @db.Decimal(40, 0)`; times are `BigInt`
   Unix seconds.
2. Create a migration with `npx prisma migrate dev --name <description>` and
   commit the generated SQL under `prisma/migrations/`. Follow
   [`docs/database-migrations.md`](database-migrations.md).
3. Update the repository mappers that read the new columns.
4. Run `npx prisma validate` and `npx prisma format --check`.

## 4. Fixtures

Refresh the fixtures so tests exercise real encoded payloads:

1. Replace [`tests/fixtures/contract-interface.txt`](../tests/fixtures/contract-interface.txt)
   with the latest `docs/interface.txt` and update its `// Commit:` header
   (the capture commands are in
   [`tests/fixtures/README.md`](../tests/fixtures/README.md)).
2. Add a captured event to
   [`tests/fixtures/get-events.json`](../tests/fixtures/get-events.json), or
   update the existing XDR if a field changed, and update the positional
   assertions in `tests/chain/events.test.ts`.
3. If the contract changes an existing event's fields, update the assertions in
   [`tests/chain/contract-interface.test.ts`](../tests/chain/contract-interface.test.ts).

The interface fixture test extracts fields from the contract spec and checks
the decoder handles them, so a mismatch between the contract and this
repository fails a unit test rather than surfacing in production.

## 5. Docs

Update the documentation that describes the indexed state:

1. If the API response shape or configuration changed, add an entry under
   `[Unreleased]` in [`CHANGELOG.md`](../CHANGELOG.md) and update the relevant
   sections of [`README.md`](../README.md) and [`docs/`](README.md).
2. If a database column was added, update
   [`docs/database-schema.md`](database-schema.md).
3. Keep [`tests/fixtures/README.md`](../tests/fixtures/README.md) in step with
   any fixture changes.

## Why unknown events are skipped silently

`decodeEvent` returns `null` for any event name it does not recognize, and the
indexer filters those out without recording failures. This is deliberate
forward compatibility: the contract can deploy a new event kind while older
indexer instances are still running, and they will continue indexing the events
they understand instead of stalling or flagging every new event as a failure.

Only events whose name is known but whose payload is malformed throw
`InvalidEventError`. Those are recorded as failed events and can be replayed
after a fix. Because unknown events are skipped, adding indexer support for a
new contract event is a backward-compatible change, but it does require a
deployment to start indexing that event.

## Testing the change

Run the focused tests first, then the repository checks:

```bash
npx vitest run tests/chain/events.test.ts \
  tests/chain/events-new.test.ts \
  tests/chain/contract-interface.test.ts
npm run typecheck
npm test
npm run build
```

If you have the contracts repository checked out, you can also check the
fixture against a downloaded interface file:

```bash
node scripts/check-contract-interface.mjs /path/to/tricklepay-contracts/docs/interface.txt
```
