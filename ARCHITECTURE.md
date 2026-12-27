# Architecture

```mermaid
flowchart LR
  C[Customer] -->|REST + SSE| API
  R[Rider] -->|pings, accept| API
  P[Mock payments] -->|signed webhook| API
  API --> PG[(PostgreSQL)]
  API -->|GEO, seen times, job| RD[(Redis)]
  RD -->|BullMQ| W[Dispatch worker]
  W --> PG
  W --> RD
  RD -->|pub/sub| API
```
One deployable: the API and the worker run in one process with separate modules.

## Data model
- `users(role, capacity, load, lat, lng)`
- `orders(status, total, paid, rider_id, idempotency_key, request_hash)`
- `offers(order_id, rider_id, status, expires_at)`
- `order_events(order_id, type, at)`: timeline for support and delay reasons
- `payment_events(id)`: webhook de-duplication
- Redis: `riders:geo`, `riders:seen`, `rider:{id}:orders`, `dispatch:waiting`

## How double assignment is prevented
1. Accept runs in one transaction and locks the order row (`FOR UPDATE`), so parallel accepts wait in line.
2. It checks the offer is still PENDING and not expired, and the order has no rider.
3. Capacity uses `UPDATE ... WHERE load < capacity`, plus a CHECK constraint.
4. Partial unique indexes allow only one pending and one accepted offer per order.
5. Dispatch reserves capacity by counting open offers, holding a lock on the rider row.
Lock order is always order then rider, which avoids deadlocks.

## Rider accepts after the timeout
`expires_at` is compared with the database clock inside the lock. A late accept gets `409 OFFER_EXPIRED`.
A 2 second sweeper re-queues the order, so it moves to the next rider within about 2 seconds of expiry.

## How location writes scale
A ping is one Redis round trip (GEOADD + ZADD) and no Postgres write; auth is checked from the JWT.
100 riders at one ping per 5s is 20 writes/s. 10,000 riders is 2,000/s.
Next step: run more API instances (state is shared) and shard the GEO key by city or zone.

## Trade-offs
- SSE over WebSocket: tracking is one-way and SSE is simpler.
- Only the latest position is stored, no history.
- ETA uses straight-line distance at 20 km/h and a 15 minute prep estimate.
- The waiting list is rebuilt from Postgres after a restart; orders waiting over 1 hour are dropped from retries.
- Publishing events happens after commit, so a crash in between loses a live event; reconnecting sends a fresh snapshot.
