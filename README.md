# Factory Logistics & Bay Interlock System

An event-driven, concurrency-safe **Factory Logistics & Bay Interlock System** controlling shared plant corridors across dynamically configured junctions (`Junction A`, `Junction B–D`, etc.) with strict safety invariants, deterministic priority scheduling, PLC controller simulation, PostgreSQL persistence, and a real-time React Operator Console.

---

## Quickstart

### Prerequisites
- **Node.js** `>= 22` and **npm** `>= 10`
- **Docker & Docker Compose** (for PostgreSQL 16)

### 1. Start PostgreSQL & Configure Environment
```bash
cp .env.example .env
npm run db:up
```

### 2. Install, Build & Run
```bash
npm install
npm run build
```

Start the backend (`http://localhost:3001`) and frontend (`http://localhost:5173`) in separate terminals:
```bash
npm run dev:backend
npm run dev:frontend
```

On startup, the backend automatically runs SQL migrations, seeds **`junction-a` ("Junction A")** if missing, and executes crash-recovery reconciliation.

### 3. Run Tests & Typechecks
```bash
# Typecheck all workspaces
npm run typecheck

# Run Domain Engine, Actor/Timer Coordinator, and Fastify/SSE tests (no DB required)
npm test

# Run PostgreSQL repository & crash-recovery integration tests (requires `npm run db:up`)
npm run test:integration --workspace=@interlock/backend
```

---

## API Reference

| Method & Path | Purpose |
| :--- | :--- |
| `GET /api/health` | Liveness check |
| `GET /api/junctions` | List all configured junctions and live snapshots |
| `POST /api/junctions` | Create a new junction dynamically (`id`, `name`, optional `description`) |
| `GET /api/junctions/:id` | Fetch a single junction snapshot |
| `POST /api/telemetry/events` | Ingest idempotent `VEHICLE_ARRIVED` / `VEHICLE_CLEARED` telemetry |
| `POST /api/junctions/:id/commands` | Submit operator intents (`MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC`, `RESET_FAIL_SAFE`) |
| `POST /api/controller/ack` | Simulate PLC `ACK`, `NACK`, `OFFLINE`, `ONLINE`, or `delay_ms` delayed ACK |
| `POST /api/controller/mode` | Switch simulated PLC between `AUTO_ACK` (150ms) and `MANUAL_ACK` |
| `GET /api/junctions/:id/history` | Query immutable audit log (`event_type`, `direction`, `mode`, `limit`, `offset`) |
| `GET /api/events/stream` | Server-Sent Events (`SNAPSHOT` + real-time `JUNCTION_UPDATED`) |

---

## 1. Architecture & Concurrency Strategy

### Architectural Separation
The codebase is structured as an `npm` workspace monorepo (`packages/shared`, `packages/backend`, `packages/frontend`) with strict inward dependencies inside `packages/backend/src/`:

1. **Transport Layer (`transport/`):** Fastify REST routes, Zod schema validation, CORS, and `SseBroadcaster`. Never contains state-machine or scheduling rules.
2. **Application Coordinator (`application/`):** `JunctionService` coordinates `PerJunctionActorQueue`, `NonBlockingTimerManager`, and repository transactions.
3. **Domain Engine (`domain/`):** Pure TypeScript finite-state machine, deterministic scheduler, arbitration rules, and runtime `assertSafetyInvariants` guard. Imports **zero** HTTP, database, or Node timer APIs—fully testable in-memory without a server or browser.
4. **Persistence Layer (`adapters/postgres/`):** PostgreSQL schema migrations, atomic `processed_events` deduplication, normalized `junction_vehicles`, state snapshots (`junctions`), and append-only `audit_logs`.
5. **Controller Adapter (`adapters/controller/`):** `PlcControllerAdapter` simulating physical signal hardware (`AUTO_ACK` ~150ms latency, `MANUAL_ACK`, and delayed/fault injection).

### Concurrency & Race-Condition Prevention
Events arriving milliseconds apart (e.g., simultaneous vehicle arrivals, operator overrides, timer callbacks, and PLC ACKs) are protected by two layers:

1. **Per-Junction In-Memory Actor Queue (`PerJunctionActorQueue`):** Every mutation targeting a `junction_id` is chained onto a per-junction FIFO promise queue. Junction A serializes strictly one event at a time while Junction B–D execute in parallel.
2. **PostgreSQL Row Locking + Optimistic Locking:** Each mutation runs inside an ACID transaction (`BEGIN ... COMMIT`) using `SELECT ... FROM junctions WHERE id = $1 FOR UPDATE` combined with an optimistic `version` check (`WHERE id = $1 AND version = $2`), with automatic retry on `OptimisticLockError`.
3. **Atomic Idempotency:** `INSERT INTO processed_events ... ON CONFLICT (event_id) DO NOTHING RETURNING event_id` deduplicates retried telemetry atomically inside the same transaction.

---

## 2. Scheduling & State Machine

### Hard Safety Invariants (`domain/invariants.ts`)
- **Coupled Mutually Exclusive Axes:** `NORTH + SOUTH` (`NS`) and `EAST + WEST` (`EW`) are coupled axes; `NS` and `EW` can never be `GREEN` (or `YELLOW`) simultaneously.
- **Mandatory Clearance Sequence:** Switching axes always steps `GREEN → YELLOW (5s) → ALL_RED (2s) → GREEN`. Direct `GREEN → GREEN` jumps are structurally prevented and asserted at runtime by `assertSafetyInvariants`. Arriving non-emergency vehicles never abort an active `YELLOW` clearance back to `GREEN`.
- **Intent-Only Control:** Clients submit domain intents (`MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC`, `RESET_FAIL_SAFE`), never raw signal colors.
- **Desired vs. Actual Separation:** Every phase transition issues a correlated `commandId` to the PLC adapter and arms a `3s` `ACK_TIMEOUT` timer. Any `NACK`, `OFFLINE`, `ACK_TIMEOUT`, or mismatch between `desiredSignals` and `actualSignals` immediately enters `DEGRADED` (`desiredSignals = ALL_RED`).

### Deterministic Scoring Formula (`domain/scheduler.ts`)
In `AUTOMATIC` mode, each axis $A \in \{\text{NS}, \text{EW}\}$ is scored as:

$$\text{Score}(A) = (10 \times \text{QueueSize}_A) + \sum_{v \in A} \text{Priority}(v) + (2 \times \text{OldestWaitSec}_A) + \text{StarvationBonus}_A$$

- **Priority Weights:** `EMPLOYEE_VEHICLE = 5`, `FORKLIFT = 15`, `TRUCK = 30`, `EMERGENCY = 1000`.
- **Starvation Protection:** If `OldestWaitSec >= 12s` or the active green axis reaches `MAX_GREEN = 12s` while the opposing axis has waiting vehicles, `+500` starvation bonus forces a safe switch.
- **Timing & Hysteresis:**
  - `MIN_GREEN = 5s`, `MAX_GREEN = 12s`, `YELLOW = 5s`, `ALL_RED = 2s`.
  - Between `5s` and `12s`, the scheduler switches only if the active axis empties out or $\text{Score}(\text{opposite}) > \text{Score}(\text{current}) \times 1.25$.
  - When all 4 queues are empty after `MIN_GREEN`, the junction safely returns to resting `ALL_RED`.

### Emergency & Manual Override Arbitration
- **Emergency Preemption:** Triggered by `VEHICLE_ARRIVED` with `vehicle_type: "EMERGENCY"`. Immediately preempts `AUTOMATIC` or `MANUAL` via `YELLOW → ALL_RED → GREEN` (or redirects an in-progress clearance).
- **Conflicting Emergencies:** An active `EMERGENCY` `GREEN` axis holds until its emergency vehicles emit `VEHICLE_CLEARED` (avoiding unsafe mid-crossing cutoffs). A conflicting emergency waits at highest priority and immediately takes over upon clearance (with a `45s` `EMERGENCY_MAX_HOLD` fallback).
- **Manual Override (`60s` TTL):** `MANUAL_GREEN_REQUEST` is rejected with `409 Conflict` during `EMERGENCY`, `DEGRADED`, or an active `YELLOW`/`ALL_RED` clearance. An `EMERGENCY` arriving during `MANUAL` preempts immediately and returns the junction to `AUTOMATIC` once cleared.
- **Fail-Safe Reset:** `RESET_FAIL_SAFE` exits `DEGRADED` only when the controller is `ONLINE`, has no unacknowledged `pendingCommand`, and confirms `actualSignals === ALL_RED`.

---

## 3. Crash Recovery Protocol

All junction snapshots (`mode`, `phase`, `desired_signals`, `actual_signals`, `pending_command`, deadlines, `version`), vehicle presence/sequence records (`junction_vehicles`), deduplication keys (`processed_events`), and append-only `audit_logs` are persisted transactionally in PostgreSQL.

On server restart (`JunctionService.initialize()` → `PostgresJunctionRepository.recoverAllOnStartup()` → `reconcileCrashRecovery()`):
1. **Mid-Transition / Unconfirmed State:** If a junction was killed during `NS_YELLOW`, `EW_YELLOW`, `ALL_RED` with a `pendingTargetAxis`, with an unacknowledged `pendingCommand`, or with `desiredSignals !== actualSignals`, recovery forces `mode = DEGRADED` (`desiredSignals = ALL_RED`) and records a `CRASH_RECOVERY_INTERLOCK` audit event. Because real-time elapsed downtime and physical PLC behavior during a crash cannot be trusted, operator verification via `RESET_FAIL_SAFE` is required before resuming traffic.
2. **Stable State:** If a junction was stably in `AUTOMATIC`, `MANUAL`, or `EMERGENCY` with confirmed signals, its queues and remaining timers (`MIN_GREEN`, `MAX_GREEN`, `MANUAL_EXPIRY`, `EMERGENCY_MAX_HOLD`) are re-armed from persisted timestamps (or expired immediately if deadlines passed while offline).

---

## 4. Assumptions / Questions / Requirement Issues

1. **Coupled Axes vs. 4 Independent Signals:** Invariant #1 forbids `NORTH+SOUTH` and `EAST+WEST` being green together. Signals are modeled as two coupled axes (`NS` and `EW`), while telemetry queues and audit filters remain per individual direction (`NORTH`, `SOUTH`, `EAST`, `WEST`).
2. **Omitted Fields in Telemetry Spec:** `POST /api/telemetry/events` lists `(event_id, vehicle_id, vehicle_type, sequence_no, timestamp)` without `junction_id` or `direction`. Both `junction_id` and `direction` are required in our schema so multi-junction routing and directional queues work cleanly; unknown `junction_id` returns `404`.
3. **`sequence_no` Scope & Out-of-Order Semantics:** `sequence_no` ($\ge 1$) is scoped per `(junction_id, vehicle_id)`. Persisting `{ lastSequenceNo, isActive }` per vehicle ensures an out-of-order `VEHICLE_CLEARED (seq 2)` followed by a late `VEHICLE_ARRIVED (seq 1)` keeps queues $\ge 0$ and never creates ghost vehicles.
4. **Initial Resting State & Green Bounds:** Junctions initialize in `ALL_RED` (`AUTOMATIC`). `MIN_GREEN = 5s` prevents rapid oscillation, and `MAX_GREEN = 12s` gives the scoring formula a `5s–12s` window before starvation protection forces a switch.
5. **Global Safety Timings:** New junctions created via `POST /api/junctions` inherit the global immutable safety timings rather than allowing custom timings that could compromise Invariant #2.
6. **Hardware Interlock Dominance:** An `EMERGENCY` telemetry arrival during `DEGRADED` mode is queued and logged, but `DEGRADED` (`ALL_RED`) remains active until the controller recovers and an operator executes `RESET_FAIL_SAFE`.
7. **Clock Authority:** Client `timestamp` is validated and recorded in audit metadata, while server UTC time drives wait-time scoring and safety timers to prevent client clock skew from affecting interlocks.

---

## 5. Implementation Status & Next Steps

### Completed
- **Shared Contracts (`@interlock/shared`):** TypeScript domain/API types, immutable global timing constants, and Zod validation schemas.
- **Domain Engine (`packages/backend/src/domain/`):** Pure FSM, safety invariant checker, deterministic scheduler, emergency/manual/fail-safe arbitration, crash-recovery reconciliation, and **14 Vitest unit tests**.
- **Persistence (`packages/backend/src/adapters/postgres/`):** SQL migrations, Junction A seeding, transactional repository with `FOR UPDATE` + optimistic locking + `event_id` deduplication, filterable audit queries, and `repository.test.ts` integration tests.
- **Application & PLC Adapter (`packages/backend/src/application/`, `adapters/controller/`):** Per-junction actor queue, non-blocking cancellable timer manager, simulated PLC adapter (`AUTO_ACK`, `MANUAL_ACK`, delayed ACK), and **4 concurrency/fake-timer tests**.
- **Transport (`packages/backend/src/transport/`):** Fastify REST endpoints, SSE live stream (`SseBroadcaster`), graceful shutdown, and **3 HTTP/SSE route tests**.
- **Operator Console (`packages/frontend/`):** React + Vite + Tailwind UI with live 4-way Desired vs. Actual view, countdowns, scorecards, telemetry/emergency/PLC simulation panel, 1-click 5-event Concurrent Stress Test, filterable audit log, multi-junction switcher/creator, and offline/conflict error banners.

### Verification Note
- `npm run build`, `npm run typecheck`, and `npm test` (21 tests across domain, coordinator, and Fastify/SSE routes) run and pass standalone.
- `packages/backend/src/adapters/postgres/__tests__/repository.test.ts` is implemented and typechecked, and requires a running PostgreSQL container (`npm run db:up`) to execute live DB integration assertions.

### Next Steps
1. **MQTT Transport Adapter:** Add an MQTT subscriber/publisher alongside REST for edge sensor gateways and physical PLC topics.
2. **Multi-Instance Scaling:** Replace the in-memory `PerJunctionActorQueue` / `SseBroadcaster` with PostgreSQL `LISTEN/NOTIFY` or Redis Streams + consistent hashing for horizontal backend replicas.
3. **Industrial PLC Protocol Driver:** Implement a concrete OPC-UA or Modbus TCP controller adapter implementing the same controller port.
4. **End-to-End Browser Tests & Observability:** Add Playwright tests against live Docker PostgreSQL and export OpenTelemetry/Prometheus metrics for phase durations and ACK latency.

---

## 6. AI / Tool Usage

- **AI Assistant (Google Antigravity):** Used collaboratively during the planning and implementation phases for requirement ambiguity analysis, designing the separated Domain/Application/Adapter architecture, writing TypeScript backend modules, React UI components, Vitest unit/concurrency/route tests, and drafting technical documentation. All architectural decisions, safety policies, timing parameters, and incremental commits were reviewed and directed interactively.
