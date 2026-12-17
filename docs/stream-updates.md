# Stream Updates (Server-Sent Events)

`GET /streams/{id}/updates` opens a Server-Sent Events (SSE) stream that
pushes a stream's updated view whenever the indexer applies a contract event
for that stream. It removes the need to poll `GET /streams/{id}` for
withdrawals, cancellations, top-ups, or recipient transfers. The same route is
also available under the versioned prefix as `GET /v1/streams/{id}/updates`.

## Request

The `:id` path parameter is a stream id encoded as a decimal `uint64`. The
stream must already exist in the database, otherwise the endpoint returns
`404 NOT_FOUND` as JSON before opening the event stream.

```bash
curl -N -i \
  -H "Accept: text/event-stream" \
  http://localhost:3000/streams/42/updates
```

`-N` disables curl's output buffering so events appear as they arrive. A
successful response starts with an initial comment that confirms the stream is
open:

```text
HTTP/1.1 200 OK
content-type: text/event-stream
cache-control: no-cache, no-transform
connection: keep-alive
x-accel-buffering: no

: connected

event: update
data: {"kind":"withdrawn","stream":{"id":"42","sender":"GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN","recipient":"GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H","token":"CBFS2HT4TIHTMWA5ZND6FEC27BRRA4V6JWOD7JIIDZVSPVAM7EJ2LZS7","totalAmount":"1000","withdrawn":"250","vested":"500","withdrawable":"250","locked":"500","progress":5000,"startTime":"1700000000","endTime":"170000003600","cliffTime":"1700000000","cancelled":false,"status":"streaming","createdLedger":100,"updatedLedger":102,"chainCreatedAt":"1700000000","reference":null}}

: heartbeat
```

While the connection is open the server also sends a `: heartbeat` SSE comment
roughly every 30 seconds so idle proxies do not drop it.

### Browser example

```js
const source = new EventSource(
  "http://localhost:3000/streams/42/updates",
);

source.addEventListener("update", (event) => {
  const payload = JSON.parse(event.data);
  console.log(payload.kind, payload.stream);
  // payload.stream is the same StreamView shape returned by GET /streams/:id.
});

source.onerror = () => {
  // EventSource reconnects automatically after a connection error. Fetch the
  // stream detail endpoint after reconnecting to resynchronise state that
  // changed while the connection was down.
  console.warn("stream updates connection lost; waiting for reconnect");
};
```

## Response headers

| Header | Value |
| --- | --- |
| `Content-Type` | `text/event-stream` |
| `Cache-Control` | `no-cache, no-transform` |
| `Connection` | `keep-alive` |
| `X-Accel-Buffering` | `no` (instructs nginx not to buffer the stream) |

The response also keeps the request id header, CORS headers, and security
headers that Fastify and the server's plugins add to all responses. Error
responses before the stream opens are normal JSON error objects containing
`code`, `error`, and `requestId`.

## Event payload

Each update is sent as a single `event: update` SSE frame. The `data:` line is
a JSON object with two fields:

| Field | Type | Description |
| --- | --- | --- |
| `kind` | string | Event kind that caused the update: `created`, `withdrawn`, `cancelled`, `topped_up`, or `recipient_transferred`. |
| `stream` | object | Full stream view at the moment the event is sent, with the same fields as `GET /streams/{id}`: `id`, `sender`, `recipient`, `token`, `totalAmount`, `withdrawn`, `vested`, `withdrawable`, `locked`, `progress`, `startTime`, `endTime`, `cliffTime`, `cancelled`, `status`, `createdLedger`, `updatedLedger`, `chainCreatedAt`, and `reference`. Amounts and timestamps are decimal strings; `progress` is a number in basis points (0–10000). |

Derived figures (`vested`, `withdrawable`, `locked`, `progress`, `status`) are
computed at send time using the same rules as the detail endpoint, so they
reflect the current clock without an extra database read per subscriber.

## Limits and lifecycle

- **Connection limit:** at most 1000 concurrent SSE connections per process
  (`MAX_SSE_CONNECTIONS`). The limit is tracked for the process as a whole, so
  it applies across both unversioned and `/v1` route registrations. When the
  limit is reached, new subscriptions receive `503` with error code
  `REQUEST_ERROR`.
- **Timeout:** a connection is closed after 5 minutes without an update event
  (`DEFAULT_SSE_TIMEOUT_MS`). Each update event resets the timer; heartbeat
  comments do not.
- **Heartbeat:** interval of 30 seconds
  (`DEFAULT_SSE_HEARTBEAT_INTERVAL_MS`). Writes are checked for errors or a
  closed socket, and a dead connection frees its slot within one heartbeat.
- **Validation and errors:** malformed stream ids return
  `400 VALIDATION_ERROR`; unknown streams return `404 NOT_FOUND`; requests can
  also receive `429 RATE_LIMITED`, `500 INTERNAL_SERVER_ERROR`, or `503` at
  connection capacity.
- **Shutdown and disconnects:** closing the client socket, a write failure, an
  idle timeout, or service shutdown closes the connection and releases its
  connection slot.

## Reconnecting

The endpoint does not keep an event history and does not emit SSE `id:` fields
or replay missed events. It sends only events emitted after the subscription
is established, beginning with the `: connected` comment. Clients should:

1. Keep an `EventSource` open; browsers reconnect automatically after the
   server closes a timed-out connection or the network drops.
2. On every reconnect, fetch `GET /streams/{id}` (or `/v1/streams/{id}`) to
   resynchronise any state that changed while disconnected.
3. Back off with jitter when reconnecting after `503` (capacity) or `429` (rate
   limit) instead of reconnecting immediately in a tight loop.
4. Close the `EventSource` when the view is no longer needed so the connection
   slot is freed promptly.

Behind a reverse proxy, preserve the streaming response headers and avoid
response buffering or compression that would hold events until the connection
closes; `X-Accel-Buffering: no` disables nginx buffering for this route.
