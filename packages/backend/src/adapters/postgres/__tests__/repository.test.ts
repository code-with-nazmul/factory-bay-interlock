import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { applyDomainInput } from '../../../domain/index.js';
import {
  DuplicateJunctionError,
  PostgresJunctionRepository,
  createPgPool,
  ensureDefaultJunction,
  runMigrations,
} from '../index.js';

describe('PostgresJunctionRepository & Crash Recovery', () => {
  let pool: Pool;
  let repo: PostgresJunctionRepository;

  beforeAll(async () => {
    pool = createPgPool();
    await runMigrations(pool);
    repo = new PostgresJunctionRepository(pool);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE TABLE junctions RESTART IDENTITY CASCADE');
    await ensureDefaultJunction(pool, 1000);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('seeds Junction A idempotently and supports creating dynamic junctions', async () => {
    await ensureDefaultJunction(pool, 2000);
    const list1 = await repo.listJunctions();
    expect(list1.map((j) => j.id)).toEqual(['junction-a']);

    await repo.createJunction({
      id: 'junction-b',
      name: 'Junction B',
      description: 'East Loading Dock',
      nowMs: 3000,
    });

    await expect(
      repo.createJunction({
        id: 'junction-b',
        name: 'Junction B Dup',
        nowMs: 3100,
      }),
    ).rejects.toThrow(DuplicateJunctionError);

    const list2 = await repo.listJunctions();
    expect(list2.map((j) => j.id)).toEqual(['junction-a', 'junction-b']);
  });

  it('persists telemetry, deduplicates event_id atomically, and filters audit history', async () => {
    const first = await repo.withJunctionTransaction('junction-a', async ({ state, claimEventId }) => {
      const claimed = await claimEventId('evt-100', 5000);
      expect(claimed).toBe(true);
      const decision = applyDomainInput(
        state,
        {
          type: 'TELEMETRY',
          eventId: 'evt-100',
          direction: 'NORTH',
          vehicleId: 'trk-10',
          vehicleType: 'TRUCK',
          eventType: 'VEHICLE_ARRIVED',
          sequenceNo: 1,
          clientTimestamp: 5000,
        },
        5000,
      );
      return {
        commit: true,
        nextState: decision.state,
        auditRecords: decision.auditRecords,
        result: decision.outcome,
      };
    });

    expect(first.state.version).toBe(2);
    expect(first.state.queues.NORTH).toHaveLength(1);
    expect(first.state.phase).toBe('NS_GREEN');

    // Duplicate event_id must be rejected by claimEventId
    const second = await repo.withJunctionTransaction('junction-a', async ({ claimEventId }) => {
      const claimed = await claimEventId('evt-100', 5100);
      expect(claimed).toBe(false);
      return { commit: false, result: 'DUPLICATE' as const };
    });
    expect(second.result).toBe('DUPLICATE');

    // Filter audit logs by direction and event_type
    const northLogs = await repo.getAuditHistory('junction-a', {
      direction: 'NORTH',
      event_type: 'TELEMETRY_ACCEPTED',
      limit: 50,
      offset: 0,
    });
    expect(northLogs.total).toBe(1);
    expect(northLogs.items[0]?.direction).toBe('NORTH');
    expect(northLogs.items[0]?.eventType).toBe('TELEMETRY_ACCEPTED');
  });

  it('recovers mid-transition junction into DEGRADED fail-safe on startup', async () => {
    // Move junction-a into NS_YELLOW with pending command
    await repo.withJunctionTransaction('junction-a', async ({ state }) => {
      let s = applyDomainInput(
        state,
        {
          type: 'TELEMETRY',
          eventId: 'e-n',
          direction: 'NORTH',
          vehicleId: 'v-n',
          vehicleType: 'TRUCK',
          eventType: 'VEHICLE_ARRIVED',
          sequenceNo: 1,
          clientTimestamp: 1000,
        },
        1000,
      ).state;
      s = applyDomainInput(
        s,
        {
          type: 'CONTROLLER_REPORT',
          status: 'ACK',
          commandId: s.pendingCommand!.commandId,
          actualSignals: s.pendingCommand!.targetSignals,
        },
        1100,
      ).state;
      s = applyDomainInput(
        s,
        {
          type: 'TELEMETRY',
          eventId: 'e-e',
          direction: 'EAST',
          vehicleId: 'v-e',
          vehicleType: 'EMERGENCY',
          eventType: 'VEHICLE_ARRIVED',
          sequenceNo: 1,
          clientTimestamp: 2000,
        },
        2000,
      ).state;
      return {
        commit: true,
        nextState: s,
        auditRecords: [],
        result: null,
      };
    });

    const beforeRestart = await repo.getJunction('junction-a');
    expect(beforeRestart?.phase).toBe('NS_YELLOW');

    const recovered = await repo.recoverAllOnStartup(9000);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.state.mode).toBe('DEGRADED');
    expect(recovered[0]?.state.phase).toBe('ALL_RED');

    const history = await repo.getAuditHistory('junction-a', {
      event_type: 'CRASH_RECOVERY_INTERLOCK',
      limit: 10,
      offset: 0,
    });
    expect(history.total).toBe(1);
  });
});
