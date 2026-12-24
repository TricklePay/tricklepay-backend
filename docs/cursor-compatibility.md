# Cursor Format and Compatibility Promise

List endpoints return an opaque `nextCursor` when another page follows. Pass it
back verbatim as the `cursor` query parameter to fetch the next page. This page
describes the compatibility rules clients can rely on.

## Cursors are opaque

**Clients must treat cursors as opaque tokens.** Do not decode them, parse
their contents, construct them, or depend on their length, character set, or
apparent structure.

The current implementation happens to be a base64url-encoded JSON object that
records the last returned stream id plus optional sort details (or, for
`GET /tokens`, the last returned token address). That encoding
is an implementation detail, not part of the API contract. It may change
without notice — for example, to add a field, compress the payload, or use a
different encoding entirely.

The only supported operations are:

1. Read `nextCursor` from a list response.
2. Send it unchanged as the `cursor` query parameter on the next request.
3. Stop when `nextCursor` is absent.

When another page follows, the response also includes an RFC 8288 `Link` header
with `rel="next"`. The link preserves the original query parameters and replaces
the paging cursor with `nextCursor`. Browsers may expose this header when CORS
is allowed.

## Lifetime and scope

- **No timer-based expiry.** A cursor does not stop working after a fixed
  number of seconds or minutes; there is no `expiresAt` to track.
- **Tied to the original query.** A cursor encodes a position within a
  particular ordering. Reusing it with different filters or a different sort
  can skip or repeat rows, because it is a keyset position rather than an
  offset. Keep the same `sender`, `recipient`, `token`, `status`,
  `minAmount`/`maxAmount`, `sort`, and `sortDirection` while paging.
- **Deletes and inserts are safe.** Cursors page by value, so streams created
  or removed between pages do not shift the window. This is why cursor
  pagination is preferred over `offset` for long-running exports.

## Invalid or old cursors

If a cursor cannot be decoded or is no longer accepted, the request fails
explicitly rather than silently restarting or returning a partial page.

**Status:** `400 Bad Request`

```json
{
  "code": "VALIDATION_ERROR",
  "error": "invalid cursor",
  "requestId": "8f0c2c1e-..."
}
```

This happens when the cursor is:

- not valid base64url or not valid JSON;
- missing a stream id, or carrying a non-decimal stream id;
- carrying a stream id outside the database's signed BIGINT range
  (`0`–`9223372036854775807`) — this includes cursors issued before ids were
  bounded to BIGINT;
- carrying an unknown `sortKey`, an invalid `sortDirection`, or a malformed
  sort value; or
- produced by an older cursor encoding that the current server no longer
  understands.

### What happens after an upgrade

A cursor created before a server upgrade may stop being accepted once the
encoding changes. The server does **not** silently fall back to the first page,
offset paging, or an empty result: it returns the `400` above so the client can
detect the stale position.

Clients should handle `400 VALIDATION_ERROR` with `error: "invalid cursor"` by
discarding the stored cursor and restarting pagination from the first page
(omit `cursor`). Do not retry the same cursor.

## Example

```bash
# First page: the response carries nextCursor.
curl -s "http://localhost:3000/streams?limit=2"
# => {"streams":[...],"nextCursor":"eyJzdHJlYW1JZCI6IjQyIn0"}

# Next page: send the token verbatim.
curl -s "http://localhost:3000/streams?limit=2&cursor=eyJzdHJlYW1JZCI6IjQyIn0"

# A stale or malformed cursor is rejected, not ignored.
curl -s "http://localhost:3000/streams?cursor=not-a-cursor"
# => {"code":"VALIDATION_ERROR","error":"invalid cursor","requestId":"..."}
```

## Related documentation

- [README pagination parameters](../README.md#pagination-parameters)
- [Query parameters decision record](query-parameters.md)
- [Efficient paging and the offset ceiling](../README.md#why-offset-is-capped-at-10000)