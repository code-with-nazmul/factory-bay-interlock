import type {
  AuditHistoryQuery,
  AuditLogEntry,
  Axis,
  ControllerSimMode,
  ControllerStatus,
  Direction,
  DirectionQueues,
  JunctionMode,
  PendingCommand,
  Phase,
  SignalsState,
  VehicleType,
} from '@interlock/shared';
import type { Pool, PoolClient } from 'pg';
import {
  createInitialJunctionState,
  reconcileCrashRecovery,
  type DomainAuditRecord,
  type DomainEffect,
  type DomainJunctionState,
  type VehicleSequenceRecord,
} from '../../domain/index.js';

export class JunctionNotFoundError extends Error {
  constructor(junctionId: string) {
    super(`Junction not found: ${junctionId}`);
    this.name = 'JunctionNotFoundError';
  }
}

export class DuplicateJunctionError extends Error {
  constructor(junctionId: string) {
    super(`Junction already exists: ${junctionId}`);
    this.name = 'DuplicateJunctionError';
  }
}

export class OptimisticLockError extends Error {
  constructor(junctionId: string, version: number) {
    super(`Optimistic lock conflict on junction ${junctionId} at version ${version}`);
    this.name = 'OptimisticLockError';
  }
}

interface JunctionRow {
  id: string;
  name: string;
  description: string | null;
  mode: JunctionMode;
  phase: Phase;
  pending_target_axis: Axis | null;
  desired_signals: SignalsState;
  actual_signals: SignalsState;
  controller_status: ControllerStatus;
  controller_sim_mode: ControllerSimMode;
  pending_command: PendingCommand | null;
  phase_started_at_ms: string | number;
  phase_deadline_at_ms: string | number | null;
  all_red_ready_at_ms: string | number;
  manual_axis: Axis | null;
  manual_expires_at_ms: string | number | null;
  emergency_axis: Axis | null;
  emergency_started_at_ms: string | number | null;
  degraded_reason: string | null;
  version: number;
  updated_at_ms: string | number;
}

interface VehicleRow {
  junction_id: string;
  vehicle_id: string;
  direction: Direction;
  vehicle_type: VehicleType;
  last_sequence_no: number;
  is_active: boolean;
  arrived_at_ms: string | number;
}

interface AuditRow {
  id: string | number;
  junction_id: string;
  event_type: AuditLogEntry['eventType'];
  direction: Direction | null;
  mode: JunctionMode;
  message: string;
  metadata: Record<string, unknown>;
  created_at_ms: string | number;
}

function mapAuditRow(row: AuditRow): AuditLogEntry {
  return {
    id: Number(row.id),
    junctionId: row.junction_id,
    eventType: row.event_type,
    direction: row.direction,
    mode: row.mode,
    message: row.message,
    metadata: row.metadata ?? {},
    createdAtMs: Number(row.created_at_ms),
  };
}

function hydrateJunctionState(
  row: JunctionRow,
  vehicleRows: VehicleRow[],
): DomainJunctionState {
  const queues: DirectionQueues = {
    NORTH: [],
    SOUTH: [],
    EAST: [],
    WEST: [],
  };
  const vehicleRegistry: Record<string, VehicleSequenceRecord> = {};

  const sorted = [...vehicleRows].sort((a, b) => {
    const diff = Number(a.arrived_at_ms) - Number(b.arrived_at_ms);
    return diff !== 0 ? diff : a.vehicle_id.localeCompare(b.vehicle_id);
  });

  for (const v of sorted) {
    const arrivedAtMs = Number(v.arrived_at_ms);
    vehicleRegistry[v.vehicle_id] = {
      lastSequenceNo: v.last_sequence_no,
      isActive: v.is_active,
      direction: v.direction,
      vehicleType: v.vehicle_type,
      arrivedAtMs,
    };
    if (v.is_active) {
      queues[v.direction].push({
        vehicleId: v.vehicle_id,
        vehicleType: v.vehicle_type,
        direction: v.direction,
        arrivedAtMs,
        lastSequenceNo: v.last_sequence_no,
      });
    }
  }

  return {
    id: row.id,
    name: row.name,
    description: row.description,
    mode: row.mode,
    phase: row.phase,
    pendingTargetAxis: row.pending_target_axis,
    desiredSignals: row.desired_signals,
    actualSignals: row.actual_signals,
    controllerStatus: row.controller_status,
    controllerSimMode: row.controller_sim_mode,
    pendingCommand: row.pending_command,
    phaseStartedAtMs: Number(row.phase_started_at_ms),
    phaseDeadlineAtMs:
      row.phase_deadline_at_ms !== null ? Number(row.phase_deadline_at_ms) : null,
    allRedReadyAtMs: Number(row.all_red_ready_at_ms),
    manualAxis: row.manual_axis,
    manualExpiresAtMs:
      row.manual_expires_at_ms !== null ? Number(row.manual_expires_at_ms) : null,
    emergencyAxis: row.emergency_axis,
    emergencyStartedAtMs:
      row.emergency_started_at_ms !== null
        ? Number(row.emergency_started_at_ms)
        : null,
    queues,
    vehicleRegistry,
    degradedReason: row.degraded_reason,
    version: Number(row.version),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

export interface TransactionContext {
  state: DomainJunctionState;
  claimEventId: (eventId: string, nowMs: number) => Promise<boolean>;
}

export type TransactionAction<T> =
  | {
      commit: true;
      nextState: DomainJunctionState;
      auditRecords: DomainAuditRecord[];
      result: T;
    }
  | {
      commit: false;
      result: T;
    };

export interface RecoveredJunction {
  state: DomainJunctionState;
  effects: DomainEffect[];
  auditEntries: AuditLogEntry[];
}

export class PostgresJunctionRepository {
  constructor(private readonly pool: Pool) {}

  async listJunctions(): Promise<DomainJunctionState[]> {
    const jRes = await this.pool.query<JunctionRow>(
      'SELECT * FROM junctions ORDER BY id ASC',
    );
    if (jRes.rows.length === 0) return [];

    const vRes = await this.pool.query<VehicleRow>(
      'SELECT * FROM junction_vehicles',
    );
    const byJunction = new Map<string, VehicleRow[]>();
    for (const v of vRes.rows) {
      const list = byJunction.get(v.junction_id) ?? [];
      list.push(v);
      byJunction.set(v.junction_id, list);
    }

    return jRes.rows.map((row) =>
      hydrateJunctionState(row, byJunction.get(row.id) ?? []),
    );
  }

  async getJunction(junctionId: string): Promise<DomainJunctionState | null> {
    const jRes = await this.pool.query<JunctionRow>(
      'SELECT * FROM junctions WHERE id = $1',
      [junctionId],
    );
    const row = jRes.rows[0];
    if (!row) return null;

    const vRes = await this.pool.query<VehicleRow>(
      'SELECT * FROM junction_vehicles WHERE junction_id = $1',
      [junctionId],
    );
    return hydrateJunctionState(row, vRes.rows);
  }

  async createJunction(params: {
    id: string;
    name: string;
    description?: string | null;
    nowMs: number;
  }): Promise<{ state: DomainJunctionState; auditEntries: AuditLogEntry[] }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const initial = createInitialJunctionState(params);

      await client.query(
        `
        INSERT INTO junctions (
          id, name, description, mode, phase, pending_target_axis,
          desired_signals, actual_signals, controller_status, controller_sim_mode,
          pending_command, phase_started_at_ms, phase_deadline_at_ms, all_red_ready_at_ms,
          manual_axis, manual_expires_at_ms, emergency_axis, emergency_started_at_ms,
          degraded_reason, version, updated_at_ms
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7::jsonb, $8::jsonb, $9, $10,
          $11::jsonb, $12, $13, $14,
          $15, $16, $17, $18,
          $19, $20, $21
        )
        `,
        [
          initial.id,
          initial.name,
          initial.description,
          initial.mode,
          initial.phase,
          initial.pendingTargetAxis,
          JSON.stringify(initial.desiredSignals),
          JSON.stringify(initial.actualSignals),
          initial.controllerStatus,
          initial.controllerSimMode,
          null,
          initial.phaseStartedAtMs,
          initial.phaseDeadlineAtMs,
          initial.allRedReadyAtMs,
          initial.manualAxis,
          initial.manualExpiresAtMs,
          initial.emergencyAxis,
          initial.emergencyStartedAtMs,
          initial.degradedReason,
          initial.version,
          initial.updatedAtMs,
        ],
      );

      const auditEntries = await this.insertAuditRecords(client, initial.id, [
        {
          eventType: 'JUNCTION_CREATED',
          direction: null,
          mode: initial.mode,
          message: `Created junction ${initial.name} (${initial.id}) in ALL_RED / AUTOMATIC`,
          metadata: { name: initial.name, description: initial.description },
          createdAtMs: params.nowMs,
        },
      ]);

      await client.query('COMMIT');
      return { state: initial, auditEntries };
    } catch (err: unknown) {
      await client.query('ROLLBACK');
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        err.code === '23505'
      ) {
        throw new DuplicateJunctionError(params.id);
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async withJunctionTransaction<T>(
    junctionId: string,
    fn: (ctx: TransactionContext) => Promise<TransactionAction<T>>,
  ): Promise<{ result: T; auditEntries: AuditLogEntry[]; state: DomainJunctionState }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const jRes = await client.query<JunctionRow>(
        'SELECT * FROM junctions WHERE id = $1 FOR UPDATE',
        [junctionId],
      );
      const row = jRes.rows[0];
      if (!row) {
        throw new JunctionNotFoundError(junctionId);
      }

      const vRes = await client.query<VehicleRow>(
        'SELECT * FROM junction_vehicles WHERE junction_id = $1',
        [junctionId],
      );
      const currentState = hydrateJunctionState(row, vRes.rows);

      const claimEventId = async (eventId: string, nowMs: number): Promise<boolean> => {
        const res = await client.query(
          `
          INSERT INTO processed_events (event_id, junction_id, created_at_ms)
          VALUES ($1, $2, $3)
          ON CONFLICT (event_id) DO NOTHING
          RETURNING event_id
          `,
          [eventId, junctionId, nowMs],
        );
        return (res.rowCount ?? 0) > 0;
      };

      const action = await fn({ state: currentState, claimEventId });

      if (!action.commit) {
        await client.query('COMMIT');
        return { result: action.result, auditEntries: [], state: currentState };
      }

      const { nextState, auditRecords, result } = action;
      const expectedVersion = currentState.version;
      const nextVersion = expectedVersion + 1;

      const updateRes = await client.query(
        `
        UPDATE junctions SET
          mode = $2,
          phase = $3,
          pending_target_axis = $4,
          desired_signals = $5::jsonb,
          actual_signals = $6::jsonb,
          controller_status = $7,
          controller_sim_mode = $8,
          pending_command = $9::jsonb,
          phase_started_at_ms = $10,
          phase_deadline_at_ms = $11,
          all_red_ready_at_ms = $12,
          manual_axis = $13,
          manual_expires_at_ms = $14,
          emergency_axis = $15,
          emergency_started_at_ms = $16,
          degraded_reason = $17,
          version = $18,
          updated_at_ms = $19
        WHERE id = $1 AND version = $20
        `,
        [
          junctionId,
          nextState.mode,
          nextState.phase,
          nextState.pendingTargetAxis,
          JSON.stringify(nextState.desiredSignals),
          JSON.stringify(nextState.actualSignals),
          nextState.controllerStatus,
          nextState.controllerSimMode,
          nextState.pendingCommand ? JSON.stringify(nextState.pendingCommand) : null,
          nextState.phaseStartedAtMs,
          nextState.phaseDeadlineAtMs,
          nextState.allRedReadyAtMs,
          nextState.manualAxis,
          nextState.manualExpiresAtMs,
          nextState.emergencyAxis,
          nextState.emergencyStartedAtMs,
          nextState.degradedReason,
          nextVersion,
          nextState.updatedAtMs,
          expectedVersion,
        ],
      );

      if (updateRes.rowCount !== 1) {
        throw new OptimisticLockError(junctionId, expectedVersion);
      }

      nextState.version = nextVersion;

      // Persist changed or new vehicle sequence records
      for (const [vehicleId, nextRec] of Object.entries(nextState.vehicleRegistry)) {
        const prevRec = currentState.vehicleRegistry[vehicleId];
        if (
          !prevRec ||
          prevRec.lastSequenceNo !== nextRec.lastSequenceNo ||
          prevRec.isActive !== nextRec.isActive ||
          prevRec.direction !== nextRec.direction ||
          prevRec.arrivedAtMs !== nextRec.arrivedAtMs
        ) {
          await client.query(
            `
            INSERT INTO junction_vehicles (
              junction_id, vehicle_id, direction, vehicle_type,
              last_sequence_no, is_active, arrived_at_ms
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            ON CONFLICT (junction_id, vehicle_id) DO UPDATE SET
              direction = EXCLUDED.direction,
              vehicle_type = EXCLUDED.vehicle_type,
              last_sequence_no = EXCLUDED.last_sequence_no,
              is_active = EXCLUDED.is_active,
              arrived_at_ms = EXCLUDED.arrived_at_ms
            `,
            [
              junctionId,
              vehicleId,
              nextRec.direction,
              nextRec.vehicleType,
              nextRec.lastSequenceNo,
              nextRec.isActive,
              nextRec.arrivedAtMs,
            ],
          );
        }
      }

      const auditEntries = await this.insertAuditRecords(
        client,
        junctionId,
        auditRecords,
      );

      await client.query('COMMIT');
      return { result, auditEntries, state: nextState };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateControllerSimMode(
    junctionId: string,
    simMode: ControllerSimMode,
    nowMs: number,
  ): Promise<DomainJunctionState> {
    const { state } = await this.withJunctionTransaction(junctionId, async ({ state }) => {
      const nextState: DomainJunctionState = {
        ...state,
        controllerSimMode: simMode,
        updatedAtMs: nowMs,
      };
      return {
        commit: true,
        nextState,
        auditRecords: [
          {
            eventType: 'OPERATOR_COMMAND',
            direction: null,
            mode: nextState.mode,
            message: `Controller simulation mode set to ${simMode}`,
            metadata: { controllerSimMode: simMode },
            createdAtMs: nowMs,
          },
        ],
        result: undefined,
      };
    });
    return state;
  }

  async getAuditHistory(
    junctionId: string,
    query: AuditHistoryQuery,
  ): Promise<{ items: AuditLogEntry[]; total: number }> {
    const existsRes = await this.pool.query(
      'SELECT 1 FROM junctions WHERE id = $1',
      [junctionId],
    );
    if (existsRes.rowCount === 0) {
      throw new JunctionNotFoundError(junctionId);
    }

    const conditions: string[] = ['junction_id = $1'];
    const params: unknown[] = [junctionId];

    if (query.event_type) {
      params.push(query.event_type);
      conditions.push(`event_type = $${params.length}`);
    }
    if (query.direction) {
      params.push(query.direction);
      conditions.push(`direction = $${params.length}`);
    }
    if (query.mode) {
      params.push(query.mode);
      conditions.push(`mode = $${params.length}`);
    }

    const whereSql = conditions.join(' AND ');

    const countRes = await this.pool.query<{ total: string }>(
      `SELECT COUNT(*) AS total FROM audit_logs WHERE ${whereSql}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const listParams = [...params, query.limit, query.offset];
    const itemsRes = await this.pool.query<AuditRow>(
      `
      SELECT id, junction_id, event_type, direction, mode, message, metadata, created_at_ms
      FROM audit_logs
      WHERE ${whereSql}
      ORDER BY id DESC
      LIMIT $${listParams.length - 1} OFFSET $${listParams.length}
      `,
      listParams,
    );

    return {
      items: itemsRes.rows.map(mapAuditRow),
      total,
    };
  }

  async recoverAllOnStartup(nowMs = Date.now()): Promise<RecoveredJunction[]> {
    const idRes = await this.pool.query<{ id: string }>(
      'SELECT id FROM junctions ORDER BY id ASC',
    );
    const recovered: RecoveredJunction[] = [];

    for (const { id } of idRes.rows) {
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

  private async insertAuditRecords(
    client: PoolClient,
    junctionId: string,
    records: DomainAuditRecord[],
  ): Promise<AuditLogEntry[]> {
    const inserted: AuditLogEntry[] = [];
    for (const rec of records) {
      const res = await client.query<AuditRow>(
        `
        INSERT INTO audit_logs (
          junction_id, event_type, direction, mode, message, metadata, created_at_ms
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
        RETURNING id, junction_id, event_type, direction, mode, message, metadata, created_at_ms
        `,
        [
          junctionId,
          rec.eventType,
          rec.direction,
          rec.mode,
          rec.message,
          JSON.stringify(rec.metadata),
          rec.createdAtMs,
        ],
      );
      if (res.rows[0]) {
        inserted.push(mapAuditRow(res.rows[0]));
      }
    }
    return inserted;
  }
}
