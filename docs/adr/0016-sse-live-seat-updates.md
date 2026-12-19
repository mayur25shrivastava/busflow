# ADR 0016: Live seat updates with Server-Sent Events and "something changed" hints

- Status: accepted
- Date: 2026-12-01

## Decision

- `GET /stream/trips/:id` is an SSE stream. The server publishes a **hint** (`rt:trip:<id>` on Redis pub/sub) when seats
  change: after a hold, after a release, and from the outbox handlers after commit (confirmed, cancelled, expired, trip
  cancelled, freed). The hint carries no seat data; the browser refetches the REST seat map.
- **Why hints, not diffs:** the REST seat map stays the single source of truth. A lost, duplicated or reordered hint
  costs at most one extra refetch; there is no per-client state to keep in sync and nothing to replay after a reconnect.
  The server sends `hello` on every (re)connect, which makes the browser refetch and repairs anything missed.
- **One Redis subscriber per API process**, reference-counted per trip (subscribe on the first viewer, unsubscribe on
  the last), so a process only receives traffic for trips someone connected to it is watching. Every instance does
  this, so there is no sticky routing.
- **Backpressure, three layers:** (1) changes are coalesced per client (150 ms + up to 100 ms jitter, so N clients do not
  refetch in the same millisecond); (2) a client whose socket buffer exceeds 64 KB is dropped (it reconnects and refetches);
  (3) caps: 5000 streams per process, 20 per IP, enforced at connect with 503/429.
- Heartbeat comment every 15 s; `X-Accel-Buffering: no`; shutdown ends every stream so `server.close()` can finish.
- Why SSE rather than WebSocket/Socket.IO: updates are one-way, SSE is plain HTTP (same auth, CORS, rate limits, proxies),
  and `EventSource` reconnects by itself.

## Alternatives

WebSocket/Socket.IO (two-way channel we do not need; sticky sessions or an adapter for scale-out); long polling (one request
per change per viewer); sending seat diffs (needs ordering, replay and resync logic); polling the REST endpoint
(simple, but load grows with viewers x frequency whether or not anything changed).

## Consequences

Every change makes each watching browser do one GET (bounded by coalescing to about 5/s per client). Hold-lapse by TTL alone
does not publish: the `hold.expire` job does, a second or so later. HTTP/1.1 allows about 6 connections per browser per
host (HTTP/2 fixes that). Streams are public like the seat map. `GET /stream/stats` (connection counters) is unauthenticated;
it should be admin-only before production. Not load-tested: the 5000-connection cap is a guess.
