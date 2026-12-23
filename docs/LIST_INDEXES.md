# List Query Indexes (#954)

| Filter / Sort | Index | Notes |
|---|---|---|
| `sender`, `createdAt DESC` | `(sender, created_at DESC, id DESC)` | Keyset pagination for sender streams |
| `recipient`, `createdAt DESC` | `(recipient, created_at DESC, id DESC)` | Keyset pagination for recipient streams |
| `status`, `createdAt DESC` | `(status, created_at DESC, id DESC)` | Status-filtered list queries |

## Running the Plan Test
Run `npm run test:integration` against Postgres to execute query-plan assertions (`EXPLAIN` index usage).

## Cost of Adding an Index
Each additional B-tree index increases write amplification on `INSERT`/`UPDATE` (stream creation, top-up, cancel) and consumes extra disk/shared-buffers memory.
