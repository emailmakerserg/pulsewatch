# PulseWatch

Lightweight, zero-dependency cron and heartbeat monitoring service with a live Server-Sent Events (SSE) web UI, built on Node.js 20+.

![PulseWatch dashboard](docs/screenshot.png)

## Features

- **Cron & Heartbeat Lifecycle**: Tracks checks across `new`, `up`, `started`, `grace`, `down`, and `paused` states with explicit state machine transitions and optimistic version locking.
- **Execution Duration Tracking**: Supports `start`, `ok`, and `fail` pings to measure job runtime (`lastDurationMs`) and detect hung jobs that exceed their grace period.
- **Alert Pipeline**:
  - **Outbound Attention Filter**: Deduplicates repeated alerts within a configurable merge window, enforces per-recipient daily alert budgets, and supports on-call recipient delegation.
  - **Concurrency Pool**: Caps parallel dispatches to downstream notifiers with queuing and optional cooldown.
  - **Retryable Outbox Queue**: Persists failed deliveries and supports manual retry (`Checks.retryAlert`) across restarts.
- **Live Web UI**: Real-time dashboard over SSE (`/api/mirror-checks/live`) with automatic revision tracking, resync on gap, and unsaved form state preservation.
- **Pluggable Persistence**: Ships with an in-memory transactional store by default and an optional PostgreSQL adapter (`DATABASE_URL`).
- **Zero Runtime Dependencies**: Pure Node.js standard library (`node:http`, `node:crypto`, `node:fs`, `node:test`).

## Quick Start

```bash
npm start
# PulseWatch listening at http://127.0.0.1:4400
```

Open `http://127.0.0.1:4400` in your browser to view the live dashboard, create checks, and send pings.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address for the HTTP server |
| `PORT` | `4400` | Listening port |
| `WATCHDOG_INTERVAL_MS` | `5000` | Background deadline evaluation interval in milliseconds |
| `OPERATOR_TOKEN` | _(unset)_ | Optional Bearer token required on `/api/*` endpoints |
| `DATABASE_URL` | _(unset)_ | Optional PostgreSQL connection string (uses in-memory store if omitted) |
| `SEED` | `Date.now()` | Deterministic PRNG seed |

## Demo Data

With the server running in one terminal (`npm start`), populate realistic sample checks in another terminal:

```bash
npm run demo
```

This runs [examples/seed-demo.js](examples/seed-demo.js) and creates four example monitors (`Nightly PostgreSQL Backup`, `Billing Webhook Sync`, `SSL Certificate Renewal`, and `Search Index Rebuild`) in `up`, `started`, and `paused` states. To target a custom host or port:

```bash
node examples/seed-demo.js http://127.0.0.1:4400
```

## HTTP API Overview

All action endpoints return a uniform JSON envelope: `{ "ok": true, "receipt": { ... } }` on success, or `{ "ok": false, "code": "...", "detail": { ... } }` on failure (`400 bad_input`, `403 forbidden`, `409 denied`, `500 crashed`).

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/healthz` | Health probe (`{ "ok": true }`) |
| `GET` | `/api/doors` | Machine-readable catalog of all registered actions and input schemas |
| `GET` | `/api/mirror-checks` | Current UI projection snapshot |
| `GET` | `/api/mirror-checks/live` | Server-Sent Events stream of live state updates |
| `POST` | `/api/checks/create` | Create a new check (`name`, `periodMs`, `graceMs`, `recipientId`, optional `tags`) |
| `POST` | `/api/checks/ping` | Record a heartbeat (`id`, optional `kind`: `ok` \| `start` \| `fail`, optional `version`) |
| `POST` | `/api/checks/pause` | Pause deadline checks (`id`, optional `version`) |
| `POST` | `/api/checks/resume` | Resume a paused check (`id`, optional `version`) |
| `POST` | `/api/checks/tick` | Manually evaluate deadlines across all active checks |
| `POST` | `/api/checks/retryAlert` | Retry a queued alert from the outbox (`queueId`) |
| `GET` | `/api/checks/inspect?id=C-1` | Fetch the current state and metadata of a single check |

### Example: Create and Ping a Check

```bash
curl -s -X POST http://127.0.0.1:4400/api/checks/create \
  -H "Content-Type: application/json" \
  -d '{"name":"Nightly Backup","periodMs":86400000,"graceMs":1800000,"recipientId":"ops","tags":"prod db"}'

curl -s -X POST http://127.0.0.1:4400/api/checks/ping \
  -H "Content-Type: application/json" \
  -d '{"id":"C-1","kind":"ok"}'
```

## Architecture

PulseWatch separates domain logic, infrastructure primitives, transport, and persistence into strictly isolated layers (verified automatically by `test/boundaries.test.js`):

- **`checks/`** — Domain core: the declarative `Check` finite state machine (`check.js`), status vocabulary (`vocabulary.js`), and `Checks` service (`index.js`) coordinating deadline evaluation and alert dispatch.
- **`components/`** — Reusable, domain-agnostic reliability primitives: `OutboundAttentionFilter` (deduplication and daily budgets), `ConcurrencyPool` (bounded parallelism with timeouts), and `RetryableOutboxQueue` (persistent retry fallback).
- **`frame/`** — Application kernel: declarative `ActionSpec` contracts and route generation, finite state machine table validation (`arcs.js`), hierarchical `ProcessTree` event bus, `UiMirroring` projections, and cooperative cancellation signals.
- **`transport/`** — Minimal HTTP/SSE server (`web-server.js`) that maps `ActionSpec` routes, serves static UI assets, and streams live projections.
- **`world/`** — External I/O adapters: wall-clock and PRNG (`real.js`), scrypt/Bearer auth helpers (`auth.js`), in-memory store (`store-memory.js`), and PostgreSQL store (`store-pg.js`).
- **`public/`** — Vanilla JS live dashboard (`index.html`, `mirror.js`, `skins.js`) with zero frontend build step.
- **`assembly.js` & `main.js`** — Composition root wiring all layers together and managing graceful startup, state restoration, and shutdown.

## Tech Stack

- **Runtime**: Node.js 20+ (CommonJS, zero npm runtime dependencies)
- **HTTP & Realtime**: Native `node:http` + Server-Sent Events (SSE)
- **Frontend**: Vanilla HTML, CSS, and JavaScript (no bundler or framework)
- **Persistence**: Built-in transactional in-memory store; optional PostgreSQL via `pg`
- **Testing**: Built-in `node:test` and `node:assert/strict`

## Deployment & Resource Requirements

PulseWatch is designed to run comfortably on minimal single-node or container infrastructure:

- **CPU**: 0.25–0.5 vCPU (single-threaded event loop; negligible idle load)
- **RAM**: 64–128 MB (typical resident memory is ~40–60 MB for hundreds of checks)
- **Disk**: < 5 MB for the application itself; minimal storage needed unless backed by PostgreSQL
- **Optional PostgreSQL**: Install `pg` (`npm install pg`) and set `DATABASE_URL=postgres://user:pass@host:5432/pulsewatch`. Tables (`records` and `settings`) are created automatically on startup.
- **Reverse Proxy**: Place behind Nginx, Caddy, or Traefik for TLS termination; disable response buffering for `/api/mirror-checks/live` so SSE events flush immediately.

## Tests

Run the full test suite (state machine coverage, architectural boundaries, action contracts, storage contracts, UI projection revisions, and alert pipeline):

```bash
npm test
```

To also run the live PostgreSQL contract test:

```bash
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/pulsewatch_test npm test
```

## License

AGPL-3.0-only — see [LICENSE](LICENSE).
