import { afterEach, describe, expect, it } from 'vitest';
import type {
  AuditHistoryQuery,
  AuditLogEntry,
  ControllerSimMode,
} from '@interlock/shared';
import {
  DuplicateJunctionError,
  JunctionNotFoundError,
  type RecoveredJunction,
  type TransactionAction,
  type TransactionContext,
} from '../../adapters/postgres/repository.js';
import { JunctionService, type JunctionRepository } from '../../application/index.js';
import {
  createInitialJunctionState,
  reconcileCrashRecovery,
  type DomainJunctionState,
} from '../../domain/index.js';
import { buildApp } from '../app.js';

class MockJunctionRepo implements JunctionRepository {
  private readonly junctions = new Map<string, DomainJunctionState>();
  private readonly events = new Set<string>();
  private readonly audits: AuditLogEntry[] = [];
  private auditId = 1;

  constructor() {
    this.junctions.set(
      'junction-a',
      createInitialJunctionState({ id: 'junction-a', name: 'Junction A', nowMs: 1000 }),
    );
  }

  async listJunctions(): Promise<DomainJunctionState[]> {
    return [...this.junctions.values()].map((j) => structuredClone(j));
  }

  async getJunction(id: string): Promise<DomainJunctionState | null> {
    const j = this.junctions.get(id);
    return j ? structuredClone(j) : null;
  }

  async createJunction(params: {
    id: string;
    name: string;
    description?: string | null;
    nowMs: number;
  }): Promise<{ state: DomainJunctionState; auditEntries: AuditLogEntry[] }> {
    if (this.junctions.has(params.id)) {
      throw new DuplicateJunctionError(params.id);
    }
    const state = createInitialJunctionState(params);
    this.junctions.set(params.id, structuredClone(state));
    const entry: AuditLogEntry = {
      id: this.auditId++,
      junctionId: state.id,
      eventType: 'JUNCTION_CREATED',
      direction: null,
      mode: state.mode,
      message: `Created ${state.id}`,
      metadata: {},
      createdAtMs: params.nowMs,
    };
    this.audits.push(entry);
    return { state, auditEntries: [entry] };
  }

  async withJunctionTransaction<T>(
    junctionId: string,
    fn: (ctx: TransactionContext) => Promise<TransactionAction<T>>,
  ): Promise<{ result: T; auditEntries: AuditLogEntry[]; state: DomainJunctionState }> {
    const current = this.junctions.get(junctionId);
    if (!current) throw new JunctionNotFoundError(junctionId);

    const staged: string[] = [];
    const action = await fn({
      state: structuredClone(current),
      claimEventId: async (eventId) => {
        if (this.events.has(eventId) || staged.includes(eventId)) return false;
        staged.push(eventId);
        return true;
      },
    });

    if (!action.commit) {
      return { result: action.result, auditEntries: [], state: structuredClone(current) };
    }

    for (const id of staged) this.events.add(id);
    const next = structuredClone(action.nextState);
    next.version = current.version + 1;
    this.junctions.set(junctionId, next);

    const inserted = action.auditRecords.map((r) => {
      const entry: AuditLogEntry = {
        id: this.auditId++,
        junctionId,
        eventType: r.eventType,
        direction: r.direction,
        mode: r.mode,
        message: r.message,
        metadata: r.metadata,
        createdAtMs: r.createdAtMs,
      };
      this.audits.push(entry);
      return entry;
    });

    return { result: action.result, auditEntries: inserted, state: structuredClone(next) };
  }

  async updateControllerSimMode(
    junctionId: string,
    simMode: ControllerSimMode,
    nowMs: number,
  ): Promise<DomainJunctionState> {
    const { state } = await this.withJunctionTransaction(junctionId, async ({ state }) => ({
      commit: true,
      nextState: { ...state, controllerSimMode: simMode, updatedAtMs: nowMs },
      auditRecords: [],
      result: undefined,
    }));
    return state;
  }

  async getAuditHistory(
    junctionId: string,
    query: AuditHistoryQuery,
  ): Promise<{ items: AuditLogEntry[]; total: number }> {
    if (!this.junctions.has(junctionId)) throw new JunctionNotFoundError(junctionId);
    const filtered = this.audits
      .filter((a) => a.junctionId === junctionId)
      .filter((a) => !query.event_type || a.eventType === query.event_type)
      .filter((a) => !query.direction || a.direction === query.direction)
      .filter((a) => !query.mode || a.mode === query.mode)
      .reverse();

    return {
      items: filtered.slice(query.offset, query.offset + query.limit),
      total: filtered.length,
    };
  }

  async recoverAllOnStartup(nowMs = Date.now()): Promise<RecoveredJunction[]> {
    const out: RecoveredJunction[] = [];
    for (const id of this.junctions.keys()) {
      const tx = await this.withJunctionTransaction(id, async ({ state }) => {
        const d = reconcileCrashRecovery(state, nowMs);
        return {
          commit: true,
          nextState: d.state,
          auditRecords: d.auditRecords,
          result: d.effects,
        };
      });
      out.push({ state: tx.state, effects: tx.result, auditEntries: tx.auditEntries });
    }
    return out;
  }
}

describe('Fastify REST & SSE Transport', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function setup() {
    const repo = new MockJunctionRepo();
    const service = new JunctionService({ repository: repo });
    const { app } = await buildApp({ service, corsOrigin: '*' });
    cleanups.push(async () => {
      service.shutdown();
      await app.close();
    });
    return { app, service };
  }

  it('validates payloads, creates dynamic junctions, and deduplicates telemetry', async () => {
    const { app } = await setup();

    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);

    // Malformed telemetry rejected with 400
    const badTelemetry = await app.inject({
      method: 'POST',
      url: '/api/telemetry/events',
      payload: { vehicle_id: 'x' },
    });
    expect(badTelemetry.statusCode).toBe(400);

    // Create Junction B
    const createB = await app.inject({
      method: 'POST',
      url: '/api/junctions',
      payload: { id: 'junction-b', name: 'Junction B', description: 'Bay 2' },
    });
    expect(createB.statusCode).toBe(201);

    // Duplicate Junction B -> 409
    const dupB = await app.inject({
      method: 'POST',
      url: '/api/junctions',
      payload: { id: 'junction-b', name: 'Junction B' },
    });
    expect(dupB.statusCode).toBe(409);

    // Valid telemetry + idempotent replay
    const payload = {
      event_id: 'evt-http-1',
      junction_id: 'junction-b',
      direction: 'NORTH',
      vehicle_id: 'trk-99',
      vehicle_type: 'TRUCK',
      event_type: 'VEHICLE_ARRIVED',
      sequence_no: 1,
      timestamp: Date.now(),
    };
    const t1 = await app.inject({ method: 'POST', url: '/api/telemetry/events', payload });
    expect(t1.statusCode).toBe(200);
    expect(t1.json().status).toBe('ACCEPTED');
    expect(t1.json().junction.phase).toBe('NS_GREEN');

    const t2 = await app.inject({ method: 'POST', url: '/api/telemetry/events', payload });
    expect(t2.statusCode).toBe(200);
    expect(t2.json().status).toBe('DUPLICATE_IGNORED');
  });

  it('rejects raw signal writes, handles controller NACK/ACK/delay, and filters audit history', async () => {
    const { app } = await setup();

    // Reject invalid raw-signal command
    const rawAttempt = await app.inject({
      method: 'POST',
      url: '/api/junctions/junction-a/commands',
      payload: { command: 'SET_RAW_GREEN', desiredSignals: { north: 'GREEN' } },
    });
    expect(rawAttempt.statusCode).toBe(400);

    // Valid MANUAL_GREEN_REQUEST
    const manualRes = await app.inject({
      method: 'POST',
      url: '/api/junctions/junction-a/commands',
      payload: { command: 'MANUAL_GREEN_REQUEST', axis: 'NS', operator_id: 'op-1' },
    });
    expect(manualRes.statusCode).toBe(200);
    expect(manualRes.json().junction.mode).toBe('MANUAL');

    // Switch sim mode to MANUAL_ACK and inject NACK -> enters DEGRADED
    const simRes = await app.inject({
      method: 'POST',
      url: '/api/controller/mode',
      payload: { junction_id: 'junction-a', sim_mode: 'MANUAL_ACK' },
    });
    expect(simRes.statusCode).toBe(200);

    const nackRes = await app.inject({
      method: 'POST',
      url: '/api/controller/ack',
      payload: {
        junction_id: 'junction-a',
        status: 'NACK',
        reason: 'PLC relay fault',
      },
    });
    expect(nackRes.statusCode).toBe(200);
    expect(nackRes.json().junction.mode).toBe('DEGRADED');

    // Delayed ACK returns 202 immediately
    const delayedRes = await app.inject({
      method: 'POST',
      url: '/api/controller/ack',
      payload: {
        junction_id: 'junction-a',
        status: 'ACK',
        delay_ms: 500,
      },
    });
    expect(delayedRes.statusCode).toBe(202);
    expect(delayedRes.json().status).toBe('SCHEDULED_DELAYED');

    // Filter history by event_type and mode
    const historyRes = await app.inject({
      method: 'GET',
      url: '/api/junctions/junction-a/history?event_type=FAIL_SAFE_ENTERED&mode=DEGRADED',
    });
    expect(historyRes.statusCode).toBe(200);
    expect(historyRes.json().total).toBe(1);
    expect(historyRes.json().items[0].eventType).toBe('FAIL_SAFE_ENTERED');
  });

  it('streams initial SNAPSHOT and live JUNCTION_UPDATED events over SSE', async () => {
    const { app } = await setup();
    const address = await app.listen({ port: 0, host: '127.0.0.1' });

    const abortController = new AbortController();
    const res = await fetch(`${address}/api/events/stream`, {
      signal: abortController.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const firstChunk = await reader.read();
    const firstText = decoder.decode(firstChunk.value);
    expect(firstText).toContain('"type":"SNAPSHOT"');

    // Trigger telemetry mutation and verify live SSE JUNCTION_UPDATED arrives
    await app.inject({
      method: 'POST',
      url: '/api/telemetry/events',
      payload: {
        event_id: 'sse-evt-1',
        junction_id: 'junction-a',
        direction: 'EAST',
        vehicle_id: 'sse-v1',
        vehicle_type: 'FORKLIFT',
        event_type: 'VEHICLE_ARRIVED',
        sequence_no: 1,
        timestamp: Date.now(),
      },
    });

    const secondChunk = await reader.read();
    const secondText = decoder.decode(secondChunk.value);
    expect(secondText).toContain('"type":"JUNCTION_UPDATED"');
    expect(secondText).toContain('"phase":"EW_GREEN"');

    abortController.abort();
  });
});
