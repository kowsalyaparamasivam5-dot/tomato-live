# Tomato Live
Order dispatch and live tracking backend: Node.js, Express, PostgreSQL, Redis, BullMQ, SSE.

Live: https://tomato-live-nvom.onrender.com · [API docs](https://tomato-live-nvom.onrender.com/docs)

## Setup
    docker compose up -d
    cp .env.example .env
    npm install
    npm start
Tests (server running with EVAL_ENABLED=true): `npm test`. Load simulator (200 orders, 100 riders): `npm run simulate`.

## Test logins
`admin@demo.test` (password = ADMIN_PASSWORD), `customer@demo.test`, `restaurant@demo.test`, `rider@demo.test` (password = DEMO_PASSWORD).
Log in at `POST /api/auth/login`. Demo password for the deployed app: YOUR_DEMO_PASSWORD

## Flow
1. `POST /api/orders` (customer, `Idempotency-Key`): `{"restaurant_id", "items":[{"name","qty","price"}] or "total", "drop":{"lat","lng"}}`
2. `POST /api/payments/webhook` (signed, 5 minute tolerance)
3. Restaurant: `POST /api/orders/:id/status` ACCEPTED, then READY
4. Rider: location pings, `GET .../offers`, accept, PICKED_UP, DELIVERED
5. Customer: `GET /api/orders/:id/track` (SSE; `Authorization` header or `?token=`)

SSE events: `snapshot`, `payment`, `status`, `rider_assigned`, `location` (with `eta_seconds`).

## Assumptions
- A restaurant cannot accept until payment succeeds.
- Customers cancel only while PLACED; restaurants while PLACED or ACCEPTED; admin until PICKED_UP.
- Support tools: `get_order_status`, `get_order_timeline`, `classify_delay`.

## Feature status
| Item | Status |
|---|---|
| M1 auth, roles, validation, errors | Done |
| M2 state machine, idempotency | Done |
| M3 rider locations, offline after 60s | Done |
| M4 dispatch with 30s offers | Done |
| M5 SSE tracking and ETA | Done (straight-line ETA) |
| M6 signed, idempotent webhook | Done |
| M7 support and delay classification | Done (LLM optional) |
| G1 race tests, G2 simulator | Done |
| Bonus: rate limiting | Auth and support routes |
| Bonus: route batching, surge | Not done (capacity 2 allows two orders, no route planning) |

## AI usage log
- Claude (Anthropic): drafted the code, tests, simulator and docs from the problem statement.
- My review and changes: deployed on Render with Neon and Redis, fixed an upload issue and a PC time zone issue, and ran npm test against the live link (2 passed).
