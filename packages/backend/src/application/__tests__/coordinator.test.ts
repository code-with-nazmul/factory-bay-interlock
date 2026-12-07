import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AuditHistoryQuery,
  AuditLogEntry,
  ControllerSimMode,
} from '@interlock/shared';
import {
  DuplicateJunctionError,
  JunctionNotFoundError,
  OptimisticLockError,
  type RecoveredJunction,
  type TransactionAction,
  type TransactionContext,
} from '../../adapters/postgres/repository.js';
import {
  applyDomainInput,
  createInitialJunctionState,
  reconcileCrashRecovery,
  type DomainJunctionState,
} from '../../domain/index.js';
import {
  CommandRejectedError,
  JunctionService,
  type JunctionRepository,
} from '../index.js';

/**
 * Async in-memory repository with artificial jitter and strict optimistic version checking
 * to prove PerJunctionActorQueue prevents race conditions under concurrent Promise.all bursts.
 */
class InMemoryTestRepository implements JunctionRepository {
  private readonly junctions = new Map<string, DomainJunctionState>();
  private readonly processedEvents = new Set<string>();
  private readonly auditLogs: AuditLogEntry[] = [];
  private auditSeq = 1;

  constructor(private readonly asyncYieldMs = 0) {}

  seed(state: DomainJunctionState): void {
    this.junctions.set(state.id, structuredClone(state));
  }

  private async yieldIo(): Promise<void> {
    if (this.asyncYieldMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.asyncYieldMs));
    } else {
      await Promise.resolve();
    }
  }

  async listJunctions(): Promise<DomainJunctionState[]> {
    return [...this.junctions.values()].map((j) => structuredClone(j));
  }

  async getJunction(junctionId: string): Promise<DomainJunctionState | null> {
    const j = this.junctions.get(junctionId);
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
      id: this.auditSeq++,
      junctionId: state.id,
      eventType: 'JUNCTION_CREATED',
      direction: null,
      mode: state.mode,
      message: `Created ${state.id}`,
      metadata: {},
      createdAtMs: params.nowMs,
    };
    this.auditLogs.push(entry);
    return { state, auditEntries: [entry] };
  }

  async withJunctionTransaction<T>(
    junctionId: string,
    fn: (ctx: TransactionContext) => Promise<TransactionAction<T>>,
  ): Promise<{ result: T; auditEntries: AuditLogEntry[]; state: DomainJunctionState }> {
    const current = this.junctions.get(junctionId);
    if (!current) throw new JunctionNotFoundError(junctionId);

    const snapshotAtStart = structuredClone(current);
    await this.yieldIo();

    const stagedEvents: string[] = [];
    const claimEventId = async (eventId: string): Promise<boolean> => {
      if (this.processedEvents.has(eventId) || stagedEvents.includes(eventId)) {
        return false;
      }
      stagedEvents.push(eventId);
      return true;
    };

    const action = await fn({ state: snapshotAtStart, claimEventId });
    await this.yieldIo();

    if (!action.commit) {
      return { result: action.result, auditEntries: [], state: snapshotAtStart };
    }

    const latest = this.junctions.get(junctionId);
    if (!latest || latest.version !== snapshotAtStart.version) {
      throw new OptimisticLockError(junctionId, snapshotAtStart.version);
    }

    for (const evt of stagedEvents) {
      this.processedEvents.add(evt);
    }
    const committed = structuredClone(action.nextState);
    committed.version = snapshotAtStart.version + 1;
    this.junctions.set(junctionId, committed);

    const inserted: AuditLogEntry[] = action.auditRecords.map((r) => {
      const entry: AuditLogEntry = {
        id: this.auditSeq++,
        junctionId,
        eventType: r.eventType,
        direction: r.direction,
        mode: r.mode,
        message: r.message,
        metadata: r.metadata,
        createdAtMs: r.createdAtMs,
      };
      this.auditLogs.push(entry);
      return entry;
    });

    return { result: action.result, auditEntries: inserted, state: structuredClone(committed) };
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
    const filtered = this.auditLogs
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
    const recovered: RecoveredJunction[] = [];
    for (const id of this.junctions.keys()) {
      const txOut = await this.withJunctionTransaction(id, async ({ state }) => {
        const decision = reconcileCrashRecovery(state, nowMs);
        return {
          commit: true,
          nextState: decision.state,
          auditRecords: decision.auditRecords,
          result: decision.effects,
        };
      });
      recovered.push({
        state: txOut.state,
        effects: txOut.result,
        auditEntries: txOut.auditEntries,
      });
    }
    return recovered;
  }
}

describe('Application Coordinator - Concurrency, Timers & PLC Simulator', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('serializes a 5-event concurrent burst without race conditions or optimistic lock failures', async () => {
    const repo = new InMemoryTestRepository(5);
    repo.seed(createInitialJunctionState({ id: 'junction-a', name: 'Junction A', nowMs: 1000 }));
    const service = new JunctionService({ repository: repo });

    try {
      const results = await Promise.allSettled([
        // 1. Truck arrives NORTH -> turns NS_GREEN
        service.ingestTelemetry({
          event_id: 'burst-1',
          junction_id: 'junction-a',
          direction: 'NORTH',
          vehicle_id: 'trk-1',
          vehicle_type: 'TRUCK',
          event_type: 'VEHICLE_ARRIVED',
          sequence_no: 1,
          timestamp: 1000,
        }),
        // 2. Duplicate retry of burst-1 -> must deduplicate cleanly
        service.ingestTelemetry({
          event_id: 'burst-1',
          junction_id: 'junction-a',
          direction: 'NORTH',
          vehicle_id: 'trk-1',
          vehicle_type: 'TRUCK',
          event_type: 'VEHICLE_ARRIVED',
          sequence_no: 1,
          timestamp: 1000,
        }),
        // 3. Forklift arrives EAST
        service.ingestTelemetry({
          event_id: 'burst-2',
          junction_id: 'junction-a',
          direction: 'EAST',
          vehicle_id: 'frk-1',
          vehicle_type: 'FORKLIFT',
          event_type: 'VEHICLE_ARRIVED',
          sequence_no: 1,
          timestamp: 1001,
        }),
        // 4. Manual override EW -> transitions NS_YELLOW
        service.executeOperatorCommand('junction-a', {
          command: 'MANUAL_GREEN_REQUEST',
          axis: 'EW',
        }),
        // 5. Emergency arrives SOUTH -> preempts MANUAL and redirects to NS!
        service.ingestTelemetry({
          event_id: 'burst-3',
          junction_id: 'junction-a',
          direction: 'SOUTH',
          vehicle_id: 'emg-1',
          vehicle_type: 'EMERGENCY',
          event_type: 'VEHICLE_ARRIVED',
          sequence_no: 1,
          timestamp: 1002,
        }),
      ]);

      expect(results[0]?.status).toBe('fulfilled');
      expect(results[1]?.status).toBe('fulfilled');
      if (results[1]?.status === 'fulfilled') {
        expect(results[1].value.status).toBe('DUPLICATE_IGNORED');
      }
      expect(results[2]?.status).toBe('fulfilled');
      expect(results[3]?.status).toBe('fulfilled');
      expect(results[4]?.status).toBe('fulfilled');

      const finalState = await service.getJunction('junction-a');
      expect(finalState.mode).toBe('EMERGENCY');
      expect(finalState.emergencyAxis).toBe('NS');
      expect(finalState.queueCounts).toEqual({
        NORTH: 1,
        SOUTH: 1,
        EAST: 1,
        WEST: 0,
      });
    } finally {
      service.shutdown();
    }
  });

  it('runs non-blocking clearance timers and AUTO_ACK PLC confirmation over fake timers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);

    const repo = new InMemoryTestRepository(0);
    repo.seed(createInitialJunctionState({ id: 'junction-a', name: 'Junction A', nowMs: 10_000 }));
    const service = new JunctionService({ repository: repo });

    try {
      await service.ingestTelemetry({
        event_id: 't1',
        junction_id: 'junction-a',
        direction: 'NORTH',
        vehicle_id: 'v1',
        vehicle_type: 'TRUCK',
        event_type: 'VEHICLE_ARRIVED',
        sequence_no: 1,
        timestamp: 10_000,
      });

      // Advance 200ms -> AUTO_ACK (150ms) confirms NS_GREEN
      await vi.advanceTimersByTimeAsync(200);
      let snap = await service.getJunction('junction-a');
      expect(snap.phase).toBe('NS_GREEN');
      expect(snap.actualSignals.north).toBe('GREEN');
      expect(snap.signalsDiverged).toBe(false);

      // Queue opposing EAST vehicle
      await service.ingestTelemetry({
        event_id: 't2',
        junction_id: 'junction-a',
        direction: 'EAST',
        vehicle_id: 'v2',
        vehicle_type: 'TRUCK',
        event_type: 'VEHICLE_ARRIVED',
        sequence_no: 1,
        timestamp: 10_200,
      });

      // Advance to MAX_GREEN (12s) -> starts NS_YELLOW (+150ms ACK)
      await vi.advanceTimersByTimeAsync(12_000);
      snap = await service.getJunction('junction-a');
      expect(snap.phase).toBe('NS_YELLOW');
      expect(snap.actualSignals.north).toBe('YELLOW');

      // Advance 5s YELLOW -> ALL_RED, then 2s ALL_RED -> EW_GREEN
      await vi.advanceTimersByTimeAsync(5_200);
      snap = await service.getJunction('junction-a');
      expect(snap.phase).toBe('ALL_RED');

      await vi.advanceTimersByTimeAsync(2_200);
      snap = await service.getJunction('junction-a');
      expect(snap.phase).toBe('EW_GREEN');
      expect(snap.actualSignals.east).toBe('GREEN');
    } finally {
      service.shutdown();
    }
  });

  it('handles non-blocking delayed ACK (>3s) by tripping DEGRADED at 3s and rejecting invalid reset', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);

    const repo = new InMemoryTestRepository(0);
    repo.seed(createInitialJunctionState({ id: 'junction-a', name: 'Junction A', nowMs: 10_000 }));
    const service = new JunctionService({ repository: repo });

    try {
      await service.setControllerSimMode({
        junction_id: 'junction-a',
        sim_mode: 'MANUAL_ACK',
      });

      const arrival = await service.ingestTelemetry({
        event_id: 'm1',
        junction_id: 'junction-a',
        direction: 'NORTH',
        vehicle_id: 'v1',
        vehicle_type: 'TRUCK',
        event_type: 'VEHICLE_ARRIVED',
        sequence_no: 1,
        timestamp: 10_000,
      });
      const cmdId = arrival.junction.pendingCommand!.commandId;

      // Schedule delayed ACK at 4000ms (returns immediately without blocking)
      const ackRes = await service.handleControllerAck({
        junction_id: 'junction-a',
        command_id: cmdId,
        status: 'ACK',
        delay_ms: 4000,
      });
      expect(ackRes.status).toBe('SCHEDULED_DELAYED');

      // At 3100ms, 3s ACK_TIMEOUT trips DEGRADED
      await vi.advanceTimersByTimeAsync(3100);
      let snap = await service.getJunction('junction-a');
      expect(snap.mode).toBe('DEGRADED');

      // At 4100ms, late ACK arrives -> stays DEGRADED
      await vi.advanceTimersByTimeAsync(1000);
      snap = await service.getJunction('junction-a');
      expect(snap.mode).toBe('DEGRADED');

      // Attempting MANUAL_GREEN_REQUEST while DEGRADED rejects with CommandRejectedError(409)
      await expect(
        service.executeOperatorCommand('junction-a', {
          command: 'MANUAL_GREEN_REQUEST',
          axis: 'NS',
        }),
      ).rejects.toThrow(CommandRejectedError);
    } finally {
      service.shutdown();
    }
  });

  it('reconciles mid-transition persisted junction on initialize() crash recovery', async () => {
    const repo = new InMemoryTestRepository(0);
    let state = createInitialJunctionState({ id: 'junction-a', name: 'Junction A', nowMs: 1000 });
    state = applyDomainInput(
      state,
      {
        type: 'TELEMETRY',
        eventId: 'c1',
        direction: 'NORTH',
        vehicleId: 'v1',
        vehicleType: 'TRUCK',
        eventType: 'VEHICLE_ARRIVED',
        sequenceNo: 1,
        clientTimestamp: 1000,
      },
      1000,
    ).state;
    state = applyDomainInput(
      state,
      {
        type: 'CONTROLLER_REPORT',
        status: 'ACK',
        commandId: state.pendingCommand!.commandId,
        actualSignals: state.pendingCommand!.targetSignals,
      },
      1100,
    ).state;
    state = applyDomainInput(
      state,
      {
        type: 'TELEMETRY',
        eventId: 'c2',
        direction: 'EAST',
        vehicleId: 'emg-2',
        vehicleType: 'EMERGENCY',
        eventType: 'VEHICLE_ARRIVED',
        sequenceNo: 1,
        clientTimestamp: 2000,
      },
      2000,
    ).state;
    expect(state.phase).toBe('NS_YELLOW');
    repo.seed(state);

    const service = new JunctionService({ repository: repo });
    try {
      const recovered = await service.initialize();
      expect(recovered[0]?.mode).toBe('DEGRADED');
      expect(recovered[0]?.phase).toBe('ALL_RED');
    } finally {
      service.shutdown();
    }
  });
});
