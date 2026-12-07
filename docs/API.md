# API Documentation — Factory Logistics & Bay Interlock System

**Base URL (Local Dev):** `http://localhost:3001`  
**Content-Type:** `application/json` (except SSE stream `text/event-stream`)  
**Postman Collection:** [docs/postman_collection.json](./postman_collection.json)

---

## Standard Error Format

All `4xx` / `5xx` errors return structured JSON:

```json
{
  "error": "VALIDATION_ERROR | NOT_FOUND | DUPLICATE_JUNCTION | COMMAND_REJECTED | INTERNAL_SERVER_ERROR",
  "message": "Human-readable explanation",
  "issues": []
}
```

- `400 Bad Request` (`VALIDATION_ERROR`): Malformed JSON body, missing required fields, invalid enum values, or invalid query parameters (`issues` contains Zod field errors).
- `404 Not Found` (`NOT_FOUND`): Target `junction_id` does not exist.
- `409 Conflict` (`DUPLICATE_JUNCTION` / `COMMAND_REJECTED`): Duplicate junction ID, or operator command blocked by safety interlock (`EMERGENCY`, `DEGRADED`, active `YELLOW`/`ALL_RED` clearance, or unmet fail-safe reset preconditions).

---

## 1. Health & Junction Management

### `GET /api/health`
Liveness check for the Fastify API server.

**Response (`200 OK`):**
```json
{
  "status": "ok",
  "timestampMs": 1765080000000
}
```

---

### `GET /api/junctions`
List all configured junctions and their live snapshots.

**Response (`200 OK`):**
```json
{
  "junctions": [
    {
      "id": "junction-a",
      "name": "Junction A",
      "description": "Primary Plant Logistics Corridor (NORTH/SOUTH <-> EAST/WEST)",
      "mode": "AUTOMATIC",
      "phase": "ALL_RED",
      "pendingTargetAxis": null,
      "desiredSignals": { "north": "RED", "south": "RED", "east": "RED", "west": "RED" },
      "actualSignals": { "north": "RED", "south": "RED", "east": "RED", "west": "RED" },
      "signalsDiverged": false,
      "controllerStatus": "ONLINE",
      "controllerSimMode": "AUTO_ACK",
      "pendingCommand": null,
      "phaseStartedAtMs": 1765080000000,
      "phaseDeadlineAtMs": null,
      "manualAxis": null,
      "manualExpiresAtMs": null,
      "emergencyAxis": null,
      "emergencyStartedAtMs": null,
      "queues": { "NORTH": [], "SOUTH": [], "EAST": [], "WEST": [] },
      "queueCounts": { "NORTH": 0, "SOUTH": 0, "EAST": 0, "WEST": 0 },
      "scores": {
        "NS": { "axis": "NS", "queueSize": 0, "queuePoints": 0, "priorityPoints": 0, "oldestWaitSec": 0, "waitPoints": 0, "starvationBonus": 0, "totalScore": 0 },
        "EW": { "axis": "EW", "queueSize": 0, "queuePoints": 0, "priorityPoints": 0, "oldestWaitSec": 0, "waitPoints": 0, "starvationBonus": 0, "totalScore": 0 }
      },
      "degradedReason": null,
      "version": 1,
      "updatedAtMs": 1765080000000
    }
  ]
}
```

---

### `POST /api/junctions`
Dynamically create a new junction (e.g., `junction-b`). New junctions start in `ALL_RED` / `AUTOMATIC` and inherit the global immutable safety timing profile.

**Request Body:**
```json
{
  "id": "junction-b",
  "name": "Junction B",
  "description": "East Loading Dock Corridor"
}
```
- `id`: lowercase slug matching `^[a-z0-9-]+$` (`2..64` chars).
- `name`: `2..100` chars.
- `description`: optional, max `300` chars.

**Responses:**
- `201 Created`: `{ "junction": <JunctionSnapshot> }`
- `400 Bad Request`: `VALIDATION_ERROR`
- `409 Conflict`: `DUPLICATE_JUNCTION`

---

### `GET /api/junctions/:id`
Fetch the current snapshot for a single junction.

**Responses:**
- `200 OK`: `{ "junction": <JunctionSnapshot> }`
- `404 Not Found`: `NOT_FOUND`

---

## 2. Idempotent Telemetry Ingestion

### `POST /api/telemetry/events`
Ingest vehicle arrival and clearance events. Deduplicates atomically by `event_id` and handles out-of-order `sequence_no` values per `(junction_id, vehicle_id)` without allowing queues to drop below `0`.

**Request Body:**
```json
{
  "event_id": "evt-truck-101",
  "junction_id": "junction-a",
  "direction": "NORTH",
  "vehicle_id": "trk-101",
  "vehicle_type": "TRUCK",
  "event_type": "VEHICLE_ARRIVED",
  "sequence_no": 1,
  "timestamp": "2026-12-07T05:30:00.000Z"
}
```

**Field Rules:**
- `direction`: `"NORTH" | "SOUTH" | "EAST" | "WEST"`
- `vehicle_type`: `"EMERGENCY" | "TRUCK" | "FORKLIFT" | "EMPLOYEE_VEHICLE"` (priority order)
- `event_type`: `"VEHICLE_ARRIVED" | "VEHICLE_CLEARED"`
- `sequence_no`: integer `>= 1` (scoped per `junction_id + vehicle_id`)
- `timestamp`: ISO-8601 datetime string or positive integer epoch ms

**Response (`200 OK`):**
```json
{
  "status": "ACCEPTED",
  "eventId": "evt-truck-101",
  "junction": { "...": "updated JunctionSnapshot" }
}
```
- `status` values:
  - `"ACCEPTED"`: Event applied to queues/FSM.
  - `"DUPLICATE_IGNORED"`: `event_id` was already processed (idempotent no-op).
  - `"STALE_IGNORED"`: `sequence_no <= lastSequenceNo` for that `vehicle_id`.
  - `"CLAMPED_NOOP"`: Out-of-order `VEHICLE_CLEARED` for an absent vehicle (clamped at `0`) or duplicate active `VEHICLE_ARRIVED`.

**Error Responses:** `400 Bad Request`, `404 Not Found`

---

## 3. Operator Commands (Intent-Only)

### `POST /api/junctions/:id/commands`
Submit an operator intent. Raw signal writes are forbidden by schema and domain validation.

#### A. `MANUAL_GREEN_REQUEST`
Locks the junction in `MANUAL` mode (60s TTL) and safely transitions to the target axis (`NS` or `EW`). Accepts either `axis` (`"NS" | "EW"`) or `direction` (`"NORTH" | "SOUTH" | "EAST" | "WEST"`).

```json
{
  "command": "MANUAL_GREEN_REQUEST",
  "axis": "EW",
  "operator_id": "operator-1",
  "reason": "Oversized pallet convoy"
}
```

#### B. `RETURN_TO_AUTOMATIC`
Releases `MANUAL` override and resumes deterministic scheduling.

```json
{
  "command": "RETURN_TO_AUTOMATIC",
  "operator_id": "operator-1"
}
```

#### C. `RESET_FAIL_SAFE`
Explicitly exits `DEGRADED` fail-safe mode back to `AUTOMATIC`. Succeeds **only** if controller is not `OFFLINE`, no `pendingCommand` is unacknowledged, and `actualSignals` are confirmed `ALL_RED`.

```json
{
  "command": "RESET_FAIL_SAFE",
  "operator_id": "operator-1",
  "reason": "Verified corridor clear and PLC ALL_RED"
}
```

**Responses:**
- `200 OK`: `{ "status": "APPLIED", "junction": <JunctionSnapshot> }`
- `400 Bad Request`: `VALIDATION_ERROR`
- `404 Not Found`: `NOT_FOUND`
- `409 Conflict`: `COMMAND_REJECTED` (e.g., command sent during `EMERGENCY`, `DEGRADED`, active `YELLOW`/`ALL_RED` clearance, or unmet `RESET_FAIL_SAFE` preconditions)

---

## 4. PLC Controller Simulation

### `POST /api/controller/mode`
Toggle a junction's simulated PLC adapter between `AUTO_ACK` (~150ms simulated confirmation latency) and `MANUAL_ACK` (waits for explicit `/api/controller/ack` calls or trips the 3s `ACK_TIMEOUT`).

**Request Body:**
```json
{
  "junction_id": "junction-a",
  "sim_mode": "MANUAL_ACK"
}
```

**Response (`200 OK`):** `{ "junction": <JunctionSnapshot> }`

---

### `POST /api/controller/ack`
Simulate a physical PLC controller response (`ACK`, `NACK`, `OFFLINE`, `ONLINE`) or a non-blocking delayed response (`delay_ms`).

**Request Body:**
```json
{
  "junction_id": "junction-a",
  "command_id": "optional-pending-command-uuid",
  "status": "ACK",
  "delay_ms": 0,
  "actual_signals": {
    "north": "RED",
    "south": "RED",
    "east": "RED",
    "west": "RED"
  },
  "reason": "Optional note"
}
```
- `status`: `"ACK" | "NACK" | "OFFLINE" | "ONLINE"`
- `delay_ms`: optional `0..30000` ms. When `> 0`, schedules the report asynchronously and returns immediately without blocking HTTP. Values `> 3000` let the 3s `ACK_TIMEOUT` trip `DEGRADED` first, then log the late ACK.
- `actual_signals`: optional override to simulate signal confirmation or divergence.

**Responses:**
- `200 OK`: `{ "status": "RECORDED", "junction": <JunctionSnapshot> }`
- `202 Accepted` (when `delay_ms > 0`): `{ "status": "SCHEDULED_DELAYED", "junction": <JunctionSnapshot> }`
- `400 Bad Request`, `404 Not Found`

---

## 5. Audit History & Real-Time SSE Stream

### `GET /api/junctions/:id/history`
Query the immutable append-only audit log for a junction, ordered newest-first.

**Query Parameters:**
- `event_type` *(optional)*: e.g. `TELEMETRY_ACCEPTED`, `PHASE_TRANSITION`, `FAIL_SAFE_ENTERED`, `CRASH_RECOVERY_INTERLOCK`
- `direction` *(optional)*: `NORTH | SOUTH | EAST | WEST`
- `mode` *(optional)*: `AUTOMATIC | MANUAL | EMERGENCY | DEGRADED`
- `limit` *(optional, default `100`, max `500`)*
- `offset` *(optional, default `0`)*

**Response (`200 OK`):**
```json
{
  "items": [
    {
      "id": 42,
      "junctionId": "junction-a",
      "eventType": "PHASE_TRANSITION",
      "direction": null,
      "mode": "AUTOMATIC",
      "message": "Phase ALL_RED -> NS_GREEN: Scheduler selected NS",
      "metadata": { "fromPhase": "ALL_RED", "toPhase": "NS_GREEN" },
      "createdAtMs": 1765080001200
    }
  ],
  "total": 42,
  "limit": 100,
  "offset": 0
}
```

---

### `GET /api/events/stream`
Server-Sent Events (`text/event-stream`) endpoint pushing real-time junction state updates without polling.

**Events Emitted:**
1. Initial connection `SNAPSHOT`:
   ```text
   data: {"type":"SNAPSHOT","junctions":[...],"timestampMs":1765080000000}
   ```
2. Live `JUNCTION_UPDATED` on every state change (telemetry, commands, non-blocking timer expirations, PLC ACKs/timeouts):
   ```text
   data: {"type":"JUNCTION_UPDATED","junction":{...},"latestAudit":{...},"timestampMs":1765080001200}
   ```
3. Periodic `: keepalive` comment every `20s`.
