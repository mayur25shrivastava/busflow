# API reference (through Phase 5)

Base path `/api/v1`. JSON in and out. Authenticated routes need `Authorization: Bearer <accessToken>`.
Money is in integer paise. Every response carries `X-Request-Id`.

**Error shape** (all failures):
```json
{ "error": { "code": "VALIDATION_ERROR", "message": "...", "details": [{ "path": "email", "message": "..." }], "requestId": "..." } }
```

Codes: `VALIDATION_ERROR` 400 · `UNAUTHENTICATED`, `INVALID_CREDENTIALS`, `TOKEN_EXPIRED`,
`REFRESH_TOKEN_INVALID` 401 · `FORBIDDEN` 403 · `NOT_FOUND` 404 · `CONFLICT`, `EMAIL_TAKEN`,
`ROUTE_IN_USE`, `BUS_IN_USE`, `STOP_IN_USE`, `BUS_SCHEDULE_CONFLICT`, `TRIP_NOT_EDITABLE`, `TRIP_DEPARTED`,
`SEATS_UNAVAILABLE`, `HOLD_LOST`, `BOOKING_STATE_INVALID` 409 · `IDEMPOTENCY_KEY_REUSED` 422 ·
`WEBHOOK_SIGNATURE_INVALID` 401 · `RATE_LIMITED` 429 · `WAITING_ROOM_REQUIRED` 403 · `SERVICE_UNAVAILABLE` 503 · `INTERNAL_ERROR` 500. Body over 100 KB is 413.

List endpoints take `page` (default 1) and `limit` (default 20, max 100) and return
`{ items, page, limit, total }`.

## Auth

| Method and path | Who | Notes |
|---|---|---|
| `POST /auth/register` | public | `{email,password(8-72),name}` -> 201 `{accessToken,refreshToken,expiresIn,user}`. Always a passenger. |
| `POST /auth/login` | public | `{email,password}` -> tokens. Same 401 for unknown email and wrong password. |
| `POST /auth/refresh` | public | `{refreshToken}` -> new pair. The old token stops working; replaying it revokes the session. |
| `POST /auth/logout` | public | `{refreshToken}` -> 204, idempotent. |
| `GET /auth/me` | any user | `{user}` |
| `POST /admin/operators` | admin | `{email,password,name,companyName}` -> 201 `{user}` |

## Stops

| Method and path | Who |
|---|---|
| `GET /stops?city=&q=` , `GET /stops/:id` | public |
| `POST /stops` `{name,city,location?}` | operator, admin |
| `PATCH /stops/:id`, `DELETE /stops/:id` | admin (409 `STOP_IN_USE` if a route uses it) |

## Routes (operator, admin)

`POST /routes` `{name, stops:[{stopId,distanceKm,minutesFromStart}], operatorId?}` where the first
stop is 0 km / 0 min, distance and time strictly increase, no stop repeats, 2-31 stops.
`GET /routes?stopId=` · `GET /routes/:id` · `PATCH /routes/:id` (stops frozen once trips exist,
409 `ROUTE_IN_USE`) · `DELETE /routes/:id` (409 if trips exist).
Responses expand stop names and cities. Operators see only their own; `operatorId` is required
for admins on create.

## Buses (operator, admin)

`POST /buses` `{regNo, rows(1-20), cols(1-6), name?, operatorId?}`, at most 60 seats. Seats get a
permanent row-major `seatIndex` and labels like `1A`. `GET /buses` · `GET /buses/:id` ·
`PATCH /buses/:id` (name only) · `DELETE /buses/:id` (409 `BUS_IN_USE` if trips exist).

## Trips (operator, admin)

`POST /trips` `{routeId, busId, departureAt(ISO, future), segmentPrices:[int paise x (stops-1)], operatorId?}`
-> 201 `{trip}` with `status: "SCHEDULED"`, `arrivalAt`, `serviceDate` (IST date), `seatCount`,
`segmentCount`, `version`. 409 `BUS_SCHEDULE_CONFLICT` if the bus has an overlapping trip.
`GET /trips?routeId=&busId=&date=YYYY-MM-DD&status=` · `GET /trips/:id` ·
`PATCH /trips/:id` `{departureAt?, segmentPrices?}` (SCHEDULED only) ·
`POST /trips/:id/cancel` (idempotent).

## Search (public, no token)

`GET /search/trips?from=<stopId>&to=<stopId>&date=YYYY-MM-DD[&includeSoldOut=true]`

`date` is the date the passenger **boards** at `from`, in IST. A trip is returned when its route
visits `from` before `to`, it is `SCHEDULED`, the bus reaches `from` on that date and has not left,
and at least one seat is free for every segment between the stops (all trips, with
`seatsAvailable: 0` where full, if `includeSoldOut=true`). Sorted by boarding time, at most 100.

```json
{ "items": [{
    "tripId": "...", "routeId": "...", "routeName": "...",
    "operator": { "id": "...", "companyName": "..." },
    "bus": { "id": "...", "regNo": "...", "name": "..." },
    "from": { "stopId": "...", "index": 1, "name": "B", "city": "..." },
    "to":   { "stopId": "...", "index": 3, "name": "D", "city": "..." },
    "boardingAt": "ISO", "arrivalAt": "ISO", "durationMinutes": 120,
    "price": 400, "seatsAvailable": 3, "totalSeats": 4 }],
  "total": 1, "query": { "from": "...", "to": "...", "date": "..." } }
```

Response header `X-Cache: HIT | MISS | BYPASS` (BYPASS = Redis unavailable, answered from MongoDB).
Results may be up to 20 s stale (ADR 0005). 400 for malformed ids, an impossible date, or
`from == to`.

`GET /search/trips/:id/seat-map?from=<stopId>&to=<stopId>` returns
`{ seatMap: { tripId, from, to, boardingAt, arrivalAt, price, layout:{rows,cols}, seats:[{seatIndex,label,row,col,state}], summary:{total,free,held,booked} } }`
where `state` is `free | held | booked` **for that segment range** (the same seat can be `booked`
A→C and `free` C→E). Not cached. 400 if the stops are off the route or in the wrong order,
404 for unknown / draft / cancelled trips, 409 `TRIP_DEPARTED` once the bus has left the boarding stop.

## Bookings (any signed-in user; you only ever see your own)

`POST /bookings/hold` with header **`Idempotency-Key`** (8-128 chars of `A-Za-z0-9._:-`, required) and body
`{ tripId, from, to, seatIndexes: [0..59] }` (1-6 unique seats). Holds the seats for `HOLD_TTL_SECONDS`
(default 300). **201** `{ booking, holdTtlSeconds }`; **200** with header `Idempotent-Replayed: true` when the same key and request
were already used; **409 `SEATS_UNAVAILABLE`** (`details.seatIndexes` lists the seats that clashed; none are held),
**409 `TRIP_DEPARTED`**, **422 `IDEMPOTENCY_KEY_REUSED`** (same key, different request), 404 unknown/draft/cancelled trip,
400 invalid input, 503 if Redis is unavailable.

`POST /bookings/:id/pay` creates the gateway order, extends the hold to `PAYMENT_WINDOW_SECONDS` (default 600) and returns
`{ booking, payment: { orderId, amount, currency, provider } }`. Idempotent. 409 `HOLD_LOST` if the hold already lapsed.

`POST /bookings/:id/cancel`: `HELD` -> released; `CONFIRMED` -> seats freed, refund by tier (48h+ 90%, 24h+ 75%, 12h+ 50%,
2h+ 25%, else 0) of the time left before boarding. Returns `{ booking, refund: { percent, amount } | null }`. Idempotent.
409 while payment is pending (`BOOKING_STATE_INVALID`) or after boarding (`TRIP_DEPARTED`).

`GET /bookings?state=&page=&limit=` · `GET /bookings/:id`. A booking is
`{ id, tripId, fromStopId, toStopId, seatIndexes, amount, state, holdExpiresAt, boardingAt, refundAmount, version, createdAt, history[] }`
with `state` one of `HELD, PAYMENT_PENDING, CONFIRMED, EXPIRED, CANCELLED, REFUNDED`.

## Payment webhook (called by the gateway, no token)

`POST /webhooks/payments` with header `X-Signature: sha256=<hex HMAC-SHA256 of the raw body with WEBHOOK_SECRET>` and body
`{ id, type: "payment.captured"|"payment.failed", createdAt, data: { orderId, paymentId, amount, currency } }`.
200 `{ received, duplicate, outcome }` (`confirmed`, `confirmed_late`, `already_captured`, `expired`, `unknown_order`,
`refunded:<reason>`, ...). 401 `WEBHOOK_SIGNATURE_INVALID`, 400 malformed. A 409 asks the gateway to retry later.

**Dev/test only** (not mounted when `NODE_ENV=production`): `POST /dev/mock-gateway/pay` with `{ orderId, amount, outcome?: "captured"|"failed" }`
plays the customer's payment: it builds a signed event and runs it through the real webhook handler.

## Payment provider settings and reconciliation (Phase 6)

Environment: `PAYMENT_PROVIDER` (`mock` = in-process, default; `http` = talk to a provider over HTTP, used by the simulator's mock gateway
service), `GATEWAY_URL`, `GATEWAY_TIMEOUT_MS`, `PAYMENT_RECONCILE_AFTER_SECONDS` (default 120). The maintenance sweep asks the provider
(`GET /orders/:id/payments`) about orders whose webhook has not arrived (or that were settled long enough ago to double-check), after this delay and then on an
exponential backoff, at most 8 looks. Anything found is applied exactly like a webhook, so repeats are harmless.

## Waitlist (any signed-in user)

`POST /waitlist` `{ tripId, from, to, seatCount (1-6) }` -> 201 `{ entry }`. 409 `WAITLIST_NOT_NEEDED` if enough seats are free
(book them instead), 409 `ALREADY_ON_WAITLIST`, 409 `WAITLIST_LIMIT` (5 active entries), 409 `TRIP_DEPARTED`, 404 unknown/unscheduled trip.
`GET /waitlist` -> `{ items }`, each `{ id, tripId, fromStopId, toStopId, seatCount, state, offeredBookingId, offerExpiresAt, createdAt, position? }`
(`position` only while `WAITING`). `state` is `WAITING, OFFERED, CONVERTED, EXPIRED, CANCELLED`.
`DELETE /waitlist/:id` leaves the list (releases an open offer). Idempotent; 404 for other people's entries.

When seats free up an entry becomes `OFFERED`: `offeredBookingId` is a normal `HELD` booking you pay with
`POST /bookings/:id/pay` before `offerExpiresAt` (`OFFER_TTL_SECONDS`, default 600).

## Notifications (any signed-in user)

`GET /notifications?page=&limit=&unreadOnly=` -> `{ items, total, page, limit, unread }`, newest first, each
`{ id, type, title, body, data, readAt, createdAt }`. `POST /notifications/:id/read` -> 204. `POST /notifications/read-all` -> `{ updated }`.
Types: `booking.confirmed`, `booking.cancelled`, `booking.refunded`, `waitlist.offered`, `waitlist.offer_expired`, `waitlist.trip_cancelled`.

## Admin: job queue

`GET /admin/queue` -> `{ queue, stats: { waiting, delayed, active, dead }, dead: [...] }`. `POST /admin/queue/dead/:id/retry` -> 202, or 404.

## Rate limits (Phase 5)

Every response may carry `RateLimit-Limit` and `RateLimit-Remaining`. Over the limit: **429** `RATE_LIMITED` with `Retry-After`
(seconds) and `details.retryAfterSeconds`. Buckets: all requests by IP 300 burst / 100 per s; `/auth/*` by IP 10 / 0.2 per s;
`/search/*` by IP 60 / 20 per s; non-GET `/bookings` and `/waitlist` by user 30 / 5 per s. The payment webhook and the dev
gateway are exempt. Redis trouble lets requests through (fail-open).

## Live updates

`GET /stream/trips/:id` (public): `text/event-stream`. Events: `hello` (on every connect: refetch the seat map now) and
`changed` (seats of this trip changed: refetch). No seat data is sent. Heartbeat comments every 15 s. 429 when the IP already
has 20 streams, 503 at the process cap or while shutting down. `GET /stream/stats` returns connection counters.

## Waiting room (signed in)

`PUT /trips/:id/waiting-room` `{ enabled, maxActive (1-10000, default 50) }` (owning operator or admin) switches admission control on
or off. While on, `POST /bookings/hold` for that trip needs an admission, else **403 `WAITING_ROOM_REQUIRED`**. The seat map
response has `waitingRoom: true`. Replays of an existing hold and waitlist offers are not gated.
`POST /waiting-room/:tripId` joins (idempotent) and `GET /waiting-room/:tripId` polls (every ~3 s; polling keeps your place):
`{ state: "ADMITTED", expiresAt }`, `{ state: "WAITING", position, queueLength }`, `{ state: "NOT_IN_ROOM" }` (dropped for inactivity)
or `{ state: "NOT_REQUIRED" }`. `DELETE /waiting-room/:tripId` -> 204 leaves or gives up the admission. 503 if Redis is down.

## Ops

`GET /health` -> `{status:"ok",uptimeSeconds}` (no dependencies) ·
`GET /ready` -> 200 `{status:"ready",checks:{mongo,redis}}` or 503 with the failing check false.
