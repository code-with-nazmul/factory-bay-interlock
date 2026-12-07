import { DEFAULT_JUNCTION_ID } from '@interlock/shared';
import type { Pool } from 'pg';
import { createInitialJunctionState } from '../../domain/index.js';

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'init_bay_interlock_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS junctions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        mode TEXT NOT NULL,
        phase TEXT NOT NULL,
        pending_target_axis TEXT,
        desired_signals JSONB NOT NULL,
        actual_signals JSONB NOT NULL,
        controller_status TEXT NOT NULL,
        controller_sim_mode TEXT NOT NULL DEFAULT 'AUTO_ACK',
        pending_command JSONB,
        phase_started_at_ms BIGINT NOT NULL,
        phase_deadline_at_ms BIGINT,
        all_red_ready_at_ms BIGINT NOT NULL,
        manual_axis TEXT,
        manual_expires_at_ms BIGINT,
        emergency_axis TEXT,
        emergency_started_at_ms BIGINT,
        degraded_reason TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at_ms BIGINT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS junction_vehicles (
        junction_id TEXT NOT NULL REFERENCES junctions(id) ON DELETE CASCADE,
        vehicle_id TEXT NOT NULL,
        direction TEXT NOT NULL,
        vehicle_type TEXT NOT NULL,
        last_sequence_no INTEGER NOT NULL,
        is_active BOOLEAN NOT NULL,
        arrived_at_ms BIGINT NOT NULL,
        PRIMARY KEY (junction_id, vehicle_id)
      );

      CREATE INDEX IF NOT EXISTS idx_junction_vehicles_active
        ON junction_vehicles (junction_id, is_active, direction, arrived_at_ms);

      CREATE TABLE IF NOT EXISTS processed_events (
        event_id TEXT PRIMARY KEY,
        junction_id TEXT NOT NULL REFERENCES junctions(id) ON DELETE CASCADE,
        created_at_ms BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_processed_events_junction
        ON processed_events (junction_id, created_at_ms);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id BIGSERIAL PRIMARY KEY,
        junction_id TEXT NOT NULL REFERENCES junctions(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        direction TEXT,
        mode TEXT NOT NULL,
        message TEXT NOT NULL,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at_ms BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_logs_junction_id
        ON audit_logs (junction_id, id DESC);

      CREATE INDEX IF NOT EXISTS idx_audit_logs_filters
        ON audit_logs (junction_id, event_type, direction, mode);
    `,
  },
];

export async function runMigrations(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const appliedRes = await client.query<{ version: number }>(
      'SELECT version FROM schema_migrations ORDER BY version ASC',
    );
    const appliedVersions = new Set(appliedRes.rows.map((r) => r.version));

    for (const migration of MIGRATIONS) {
      if (!appliedVersions.has(migration.version)) {
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name) VALUES ($1, $2)',
          [migration.version, migration.name],
        );
      }
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function ensureDefaultJunction(
  pool: Pool,
  nowMs = Date.now(),
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const initial = createInitialJunctionState({
      id: DEFAULT_JUNCTION_ID,
      name: 'Junction A',
      description: 'Primary Plant Logistics Corridor (NORTH/SOUTH <-> EAST/WEST)',
      nowMs,
    });

    const insertRes = await client.query(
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
      ON CONFLICT (id) DO NOTHING
      RETURNING id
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

    if (insertRes.rowCount && insertRes.rowCount > 0) {
      await client.query(
        `
        INSERT INTO audit_logs (
          junction_id, event_type, direction, mode, message, metadata, created_at_ms
        ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
        `,
        [
          initial.id,
          'JUNCTION_CREATED',
          null,
          initial.mode,
          'Seeded default Junction A in ALL_RED / AUTOMATIC',
          JSON.stringify({ seeded: true }),
          nowMs,
        ],
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
