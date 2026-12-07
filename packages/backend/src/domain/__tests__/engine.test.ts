import { describe, expect, it } from 'vitest';
import { TIMINGS, type Direction, type VehicleType } from '@interlock/shared';
import {
  ALL_RED_SIGNALS,
  SafetyInvariantViolationError,
  applyDomainInput,
  assertSafetyInvariants,
  computeAxisScore,
  createInitialJunctionState,
  reconcileCrashRecovery,
  type DomainJunctionState,
} from '../index.js';

let seqCounter = 1;
const fixedId = () => `cmd-${seqCounter++}`;

function ackPending(
  state: DomainJunctionState,
  nowMs: number,
): DomainJunctionState {
  if (!state.pendingCommand) return state;
  return applyDomainInput(
    state,
    {
      type: 'CONTROLLER_REPORT',
      status: 'ACK',
      commandId: state.pendingCommand.commandId,
      actualSignals: state.pendingCommand.targetSignals,
    },
    nowMs,
    fixedId,
  ).state;
}

function arrive(
  state: DomainJunctionState,
  params: {
    eventId: string;
    direction: Direction;
    vehicleId: string;
    vehicleType: VehicleType;
    sequenceNo: number;
    nowMs: number;
    autoAck?: boolean;
  },
) {
  const res = applyDomainInput(
    state,
    {
      type: 'TELEMETRY',
      eventId: params.eventId,
      direction: params.direction,
      vehicleId: params.vehicleId,
      vehicleType: params.vehicleType,
      eventType: 'VEHICLE_ARRIVED',
      sequenceNo: params.sequenceNo,
      clientTimestamp: params.nowMs,
    },
    params.nowMs,
    fixedId,
  );
  return {
    ...res,
    state: params.autoAck === false ? res.state : ackPending(res.state, params.nowMs + 50),
  };
}

function clearVehicle(
  state: DomainJunctionState,
  params: {
    eventId: string;
    direction: Direction;
    vehicleId: string;
    vehicleType: VehicleType;
    sequenceNo: number;
    nowMs: number;
    autoAck?: boolean;
  },
) {
  const res = applyDomainInput(
    state,
    {
      type: 'TELEMETRY',
      eventId: params.eventId,
      direction: params.direction,
      vehicleId: params.vehicleId,
      vehicleType: params.vehicleType,
      eventType: 'VEHICLE_CLEARED',
      sequenceNo: params.sequenceNo,
      clientTimestamp: params.nowMs,
    },
    params.nowMs,
    fixedId,
  );
  return {
    ...res,
    state: params.autoAck === false ? res.state : ackPending(res.state, params.nowMs + 50),
  };
}

describe('Domain Engine - Safety Invariants & State Machine', () => {
  it('starts in ALL_RED, AUTOMATIC, ONLINE', () => {
    const state = createInitialJunctionState({
      id: 'junction-a',
      name: 'Junction A',
      nowMs: 1000,
    });
    expect(state.phase).toBe('ALL_RED');
    expect(state.mode).toBe('AUTOMATIC');
    expect(state.desiredSignals).toEqual(ALL_RED_SIGNALS);
    expect(state.actualSignals).toEqual(ALL_RED_SIGNALS);
    expect(state.controllerStatus).toBe('ONLINE');
  });

  it('throws SafetyInvariantViolationError on conflicting greens or direct GREEN -> GREEN', () => {
    expect(() =>
      assertSafetyInvariants(
        'NS_GREEN',
        'EW_GREEN',
        'AUTOMATIC',
        { north: 'RED', south: 'RED', east: 'GREEN', west: 'GREEN' },
        0,
        10000,
      ),
    ).toThrow(SafetyInvariantViolationError);

    expect(() =>
      assertSafetyInvariants(
        'ALL_RED',
        'NS_GREEN',
        'AUTOMATIC',
        { north: 'GREEN', south: 'GREEN', east: 'GREEN', west: 'RED' },
        0,
        10000,
      ),
    ).toThrow(SafetyInvariantViolationError);

    // ALL_RED dwell violation (< 2s)
    expect(() =>
      assertSafetyInvariants(
        'ALL_RED',
        'EW_GREEN',
        'AUTOMATIC',
        { north: 'RED', south: 'RED', east: 'GREEN', west: 'GREEN' },
        5000,
        4000,
      ),
    ).toThrow(SafetyInvariantViolationError);
  });

  it('enforces mandatory GREEN -> YELLOW (5s) -> ALL_RED (2s) -> GREEN clearance', () => {
    let s = createInitialJunctionState({ id: 'junction-a', name: 'Junction A', nowMs: 0 });
    s = arrive(s, {
      eventId: 'e1',
      direction: 'NORTH',
      vehicleId: 'v-n1',
      vehicleType: 'TRUCK',
      sequenceNo: 1,
      nowMs: 1000,
    }).state;
    expect(s.phase).toBe('NS_GREEN');

    // Clear North and queue East at t=6000 (after MIN_GREEN 5s)
    s = arrive(s, {
      eventId: 'e2',
      direction: 'EAST',
      vehicleId: 'v-e1',
      vehicleType: 'TRUCK',
      sequenceNo: 1,
      nowMs: 6000,
    }).state;
    s = clearVehicle(s, {
      eventId: 'e3',
      direction: 'NORTH',
      vehicleId: 'v-n1',
      vehicleType: 'TRUCK',
      sequenceNo: 2,
      nowMs: 6500,
    }).state;

    // Must enter NS_YELLOW first, never directly EW_GREEN
    expect(s.phase).toBe('NS_YELLOW');
    expect(s.pendingTargetAxis).toBe('EW');

    // New arrival on NORTH during YELLOW must NOT abort YELLOW back to GREEN
    s = arrive(s, {
      eventId: 'e4',
      direction: 'NORTH',
      vehicleId: 'v-n2',
      vehicleType: 'TRUCK',
      sequenceNo: 1,
      nowMs: 8000,
    }).state;
    expect(s.phase).toBe('NS_YELLOW');

    // At 6500 + 5000 = 11500, YELLOW expires -> ALL_RED
    s = ackPending(
      applyDomainInput(
        s,
        { type: 'TIMER_EXPIRED', kind: 'PHASE_CLEARANCE' },
        11500,
        fixedId,
      ).state,
      11550,
    );
    expect(s.phase).toBe('ALL_RED');

    // Early timer tick before 2s ALL_RED dwell does nothing
    s = applyDomainInput(
      s,
      { type: 'TIMER_EXPIRED', kind: 'PHASE_CLEARANCE' },
      12500,
      fixedId,
    ).state;
    expect(s.phase).toBe('ALL_RED');

    // At 11500 + 2000 = 13500, ALL_RED completes -> EW_GREEN
    s = ackPending(
      applyDomainInput(
        s,
        { type: 'TIMER_EXPIRED', kind: 'PHASE_CLEARANCE' },
        13500,
        fixedId,
      ).state,
      13550,
    );
    expect(s.phase).toBe('EW_GREEN');
  });
});

describe('Domain Engine - Telemetry Idempotency & Out-of-Order Sequences', () => {
  it('handles out-of-order CLEARED before ARRIVED without negative queues or ghost vehicles', () => {
    let s = createInitialJunctionState({ id: 'j-a', name: 'Junction A', nowMs: 0 });

    // CLEARED (seq 2) arrives first
    const r1 = clearVehicle(s, {
      eventId: 'e-clr',
      direction: 'NORTH',
      vehicleId: 'fork-1',
      vehicleType: 'FORKLIFT',
      sequenceNo: 2,
      nowMs: 1000,
    });
    expect(r1.outcome.kind).toBe('CLAMPED_NOOP');
    expect(r1.state.queues.NORTH).toHaveLength(0);

    // Late ARRIVED (seq 1) arrives afterward -> must be ignored as stale
    const r2 = arrive(r1.state, {
      eventId: 'e-arr',
      direction: 'NORTH',
      vehicleId: 'fork-1',
      vehicleType: 'FORKLIFT',
      sequenceNo: 1,
      nowMs: 1050,
    });
    expect(r2.outcome.kind).toBe('STALE_IGNORED');
    expect(r2.state.queues.NORTH).toHaveLength(0);
    expect(r2.state.phase).toBe('ALL_RED');
  });

  it('ignores duplicate active ARRIVED and clamps CLEARED on empty queue', () => {
    let s = createInitialJunctionState({ id: 'j-a', name: 'Junction A', nowMs: 0 });
    s = arrive(s, {
      eventId: 'e1',
      direction: 'WEST',
      vehicleId: 'emp-1',
      vehicleType: 'EMPLOYEE_VEHICLE',
      sequenceNo: 1,
      nowMs: 1000,
    }).state;

    const dup = arrive(s, {
      eventId: 'e2',
      direction: 'WEST',
      vehicleId: 'emp-1',
      vehicleType: 'EMPLOYEE_VEHICLE',
      sequenceNo: 2,
      nowMs: 1100,
    });
    expect(dup.outcome.kind).toBe('CLAMPED_NOOP');
    expect(dup.state.queues.WEST).toHaveLength(1);
  });
});

describe('Domain Engine - Scheduling & Starvation Protection', () => {
  it('computes priority scores and enforces MAX_GREEN starvation switch', () => {
    let s = createInitialJunctionState({ id: 'j-a', name: 'Junction A', nowMs: 0 });

    // 1 Employee vehicle on NORTH arrives first -> NS turns GREEN at t=1000
    s = arrive(s, {
      eventId: 'e1',
      direction: 'NORTH',
      vehicleId: 'emp-n1',
      vehicleType: 'EMPLOYEE_VEHICLE',
      sequenceNo: 1,
      nowMs: 1000,
    }).state;
    expect(s.phase).toBe('NS_GREEN');

    // Heavy Truck arrives on EAST at t=2000; MIN_GREEN not elapsed until t=6000
    s = arrive(s, {
      eventId: 'e2',
      direction: 'EAST',
      vehicleId: 'trk-e1',
      vehicleType: 'TRUCK',
      sequenceNo: 1,
      nowMs: 2000,
    }).state;
    expect(s.phase).toBe('NS_GREEN');

    // Keep NS busy with another truck so score stays competitive, wait until MAX_GREEN (1000 + 12000 = 13000)
    s = arrive(s, {
      eventId: 'e3',
      direction: 'SOUTH',
      vehicleId: 'trk-s1',
      vehicleType: 'TRUCK',
      sequenceNo: 1,
      nowMs: 3000,
    }).state;

    const nsScore = computeAxisScore(s.queues, 'NS', 13000);
    const ewScore = computeAxisScore(s.queues, 'EW', 13000);
    expect(nsScore.totalScore).toBeGreaterThan(0);
    expect(ewScore.totalScore).toBeGreaterThan(0);

    // At t=13000, MAX_GREEN forces starvation switch to EW via NS_YELLOW
    s = ackPending(
      applyDomainInput(s, { type: 'TIMER_EXPIRED', kind: 'MAX_GREEN' }, 13000, fixedId)
        .state,
      13050,
    );
    expect(s.phase).toBe('NS_YELLOW');
    expect(s.pendingTargetAxis).toBe('EW');
  });

  it('returns to idle ALL_RED when all queues empty after MIN_GREEN', () => {
    let s = createInitialJunctionState({ id: 'j-a', name: 'Junction A', nowMs: 0 });
    s = arrive(s, {
      eventId: 'e1',
      direction: 'NORTH',
      vehicleId: 'v1',
      vehicleType: 'FORKLIFT',
      sequenceNo: 1,
      nowMs: 1000,
    }).state;
    expect(s.phase).toBe('NS_GREEN');

    // Clear at t=6500 (> 5s MIN_GREEN)
    s = clearVehicle(s, {
      eventId: 'e2',
      direction: 'NORTH',
      vehicleId: 'v1',
      vehicleType: 'FORKLIFT',
      sequenceNo: 2,
      nowMs: 6500,
    }).state;
    expect(s.phase).toBe('NS_YELLOW');
    expect(s.pendingTargetAxis).toBeNull();

    s = ackPending(
      applyDomainInput(s, { type: 'TIMER_EXPIRED', kind: 'PHASE_CLEARANCE' }, 11500, fixedId)
        .state,
      11550,
    );
    expect(s.phase).toBe('ALL_RED');
  });
});

describe('Domain Engine - Emergency & Manual Override Arbitration', () => {
  it('preempts MANUAL mode for EMERGENCY, queues conflicting emergency FCFS, then returns to AUTOMATIC', () => {
    let s = createInitialJunctionState({ id: 'j-a', name: 'Junction A', nowMs: 0 });

    // Operator requests MANUAL NS green at t=1000
    s = ackPending(
      applyDomainInput(
        s,
        { type: 'OPERATOR_COMMAND', command: 'MANUAL_GREEN_REQUEST', axis: 'NS' },
        1000,
        fixedId,
      ).state,
      1050,
    );
    expect(s.mode).toBe('MANUAL');
    expect(s.phase).toBe('NS_GREEN');

    // Emergency arrives on EAST at t=2000 (immediately preempts MANUAL even before MIN_GREEN!)
    s = arrive(s, {
      eventId: 'emg-e',
      direction: 'EAST',
      vehicleId: 'amb-1',
      vehicleType: 'EMERGENCY',
      sequenceNo: 1,
      nowMs: 2000,
    }).state;
    expect(s.mode).toBe('EMERGENCY');
    expect(s.emergencyAxis).toBe('EW');
    expect(s.phase).toBe('NS_YELLOW');

    // Conflicting manual command during EMERGENCY must be rejected (409)
    const rejectedManual = applyDomainInput(
      s,
      { type: 'OPERATOR_COMMAND', command: 'MANUAL_GREEN_REQUEST', axis: 'NS' },
      3000,
      fixedId,
    );
    expect(rejectedManual.outcome).toEqual({
      kind: 'REJECTED',
      statusCode: 409,
      reason: expect.stringContaining('EMERGENCY'),
    });

    // Complete YELLOW (2000 + 5000 = 7000) -> ALL_RED -> GREEN (9000)
    s = ackPending(
      applyDomainInput(s, { type: 'TIMER_EXPIRED', kind: 'PHASE_CLEARANCE' }, 7000, fixedId)
        .state,
      7050,
    );
    expect(s.phase).toBe('ALL_RED');
    s = ackPending(
      applyDomainInput(s, { type: 'TIMER_EXPIRED', kind: 'PHASE_CLEARANCE' }, 9000, fixedId)
        .state,
      9050,
    );
    expect(s.phase).toBe('EW_GREEN');

    // Conflicting emergency arrives on NORTH at t=9500 -> does NOT interrupt EW mid-crossing!
    s = arrive(s, {
      eventId: 'emg-n',
      direction: 'NORTH',
      vehicleId: 'fire-1',
      vehicleType: 'EMERGENCY',
      sequenceNo: 1,
      nowMs: 9500,
    }).state;
    expect(s.phase).toBe('EW_GREEN');
    expect(s.emergencyAxis).toBe('EW');

    // Clear amb-1 on EAST at t=11000 -> immediately switches to waiting NS emergency!
    s = clearVehicle(s, {
      eventId: 'emg-e-clr',
      direction: 'EAST',
      vehicleId: 'amb-1',
      vehicleType: 'EMERGENCY',
      sequenceNo: 2,
      nowMs: 11000,
    }).state;
    expect(s.mode).toBe('EMERGENCY');
    expect(s.emergencyAxis).toBe('NS');
    expect(s.phase).toBe('EW_YELLOW');

    // Complete clearance -> NS_GREEN
    s = ackPending(
      applyDomainInput(s, { type: 'TIMER_EXPIRED', kind: 'PHASE_CLEARANCE' }, 16000, fixedId)
        .state,
      16050,
    );
    s = ackPending(
      applyDomainInput(s, { type: 'TIMER_EXPIRED', kind: 'PHASE_CLEARANCE' }, 18000, fixedId)
        .state,
      18050,
    );
    expect(s.phase).toBe('NS_GREEN');

    // Clear fire-1 -> returns to AUTOMATIC (not MANUAL!)
    s = clearVehicle(s, {
      eventId: 'emg-n-clr',
      direction: 'NORTH',
      vehicleId: 'fire-1',
      vehicleType: 'EMERGENCY',
      sequenceNo: 2,
      nowMs: 19000,
    }).state;
    expect(s.mode).toBe('AUTOMATIC');
    expect(s.manualAxis).toBeNull();
  });

  it('expires MANUAL override after 60s TTL and rejects commands during active clearance', () => {
    let s = createInitialJunctionState({ id: 'j-a', name: 'Junction A', nowMs: 0 });
    s = ackPending(
      applyDomainInput(
        s,
        { type: 'OPERATOR_COMMAND', command: 'MANUAL_GREEN_REQUEST', axis: 'NS' },
        1000,
        fixedId,
      ).state,
      1050,
    );
    expect(s.mode).toBe('MANUAL');

    // Request EW green -> starts NS_YELLOW
    s = ackPending(
      applyDomainInput(
        s,
        { type: 'OPERATOR_COMMAND', command: 'MANUAL_GREEN_REQUEST', axis: 'EW' },
        2000,
        fixedId,
      ).state,
      2050,
    );
    expect(s.phase).toBe('NS_YELLOW');

    // Conflicting command mid-YELLOW must be rejected with 409
    const midClearance = applyDomainInput(
      s,
      { type: 'OPERATOR_COMMAND', command: 'MANUAL_GREEN_REQUEST', axis: 'NS' },
      3000,
      fixedId,
    );
    expect(midClearance.outcome.kind).toBe('REJECTED');
    expect(midClearance.outcome.statusCode).toBe(409);

    // Expire manual TTL at 2000 + 60000 = 62000
    s = applyDomainInput(s, { type: 'TIMER_EXPIRED', kind: 'MANUAL_EXPIRY' }, 62000, fixedId)
      .state;
    expect(s.mode).toBe('AUTOMATIC');
  });
});

describe('Domain Engine - Desired vs Actual State, Controller Faults & Crash Recovery', () => {
  it('enters DEGRADED on ACK timeout, ignores late ACK exit, and recovers only on explicit RESET_FAIL_SAFE', () => {
    let s = createInitialJunctionState({ id: 'j-a', name: 'Junction A', nowMs: 0 });
    // Arrival triggers NS_GREEN command without ACKing it
    s = arrive(s, {
      eventId: 'e1',
      direction: 'NORTH',
      vehicleId: 'v1',
      vehicleType: 'TRUCK',
      sequenceNo: 1,
      nowMs: 1000,
      autoAck: false,
    }).state;
    expect(s.pendingCommand).not.toBeNull();
    expect(s.desiredSignals.north).toBe('GREEN');
    expect(s.actualSignals).toEqual(ALL_RED_SIGNALS);

    const timedOutCmdId = s.pendingCommand!.commandId;

    // 3s ACK timeout fires at t=4000 -> DEGRADED (desired = ALL_RED, issues fail-safe ALL_RED cmd)
    s = applyDomainInput(
      s,
      { type: 'TIMER_EXPIRED', kind: 'ACK_TIMEOUT', token: timedOutCmdId },
      4000,
      fixedId,
    ).state;
    expect(s.mode).toBe('DEGRADED');
    expect(s.desiredSignals).toEqual(ALL_RED_SIGNALS);
    expect(s.pendingCommand?.targetPhase).toBe('ALL_RED');
    const failSafeCmdId = s.pendingCommand!.commandId;

    // Late ACK for the old timedOutCmdId arrives at t=5000 -> must stay DEGRADED and keep failSafeCmdId pending
    s = applyDomainInput(
      s,
      {
        type: 'CONTROLLER_REPORT',
        status: 'ACK',
        commandId: timedOutCmdId,
        actualSignals: ALL_RED_SIGNALS,
      },
      5000,
      fixedId,
    ).state;
    expect(s.mode).toBe('DEGRADED');
    expect(s.pendingCommand?.commandId).toBe(failSafeCmdId);

    // PLC confirms fail-safe ALL_RED command -> controller ONLINE, still DEGRADED until operator resets
    s = applyDomainInput(
      s,
      {
        type: 'CONTROLLER_REPORT',
        status: 'ACK',
        commandId: failSafeCmdId,
        actualSignals: ALL_RED_SIGNALS,
      },
      5050,
      fixedId,
    ).state;
    expect(s.mode).toBe('DEGRADED');
    expect(s.controllerStatus).toBe('ONLINE');
    expect(s.pendingCommand).toBeNull();

    // Explicit RESET_FAIL_SAFE at t=5100 succeeds; waits remaining ALL_RED 2s dwell (until t=6000) then turns NS_GREEN
    const resetRes = applyDomainInput(
      s,
      { type: 'OPERATOR_COMMAND', command: 'RESET_FAIL_SAFE', operatorId: 'op-1' },
      5100,
      fixedId,
    );
    expect(resetRes.outcome.kind).toBe('APPLIED');
    expect(resetRes.state.mode).toBe('AUTOMATIC');
    expect(resetRes.state.phase).toBe('ALL_RED');

    s = ackPending(
      applyDomainInput(
        resetRes.state,
        { type: 'TIMER_EXPIRED', kind: 'PHASE_CLEARANCE' },
        6000,
        fixedId,
      ).state,
      6050,
    );
    expect(s.phase).toBe('NS_GREEN');
  });

  it('sets controllerStatus TIMED_OUT if fail-safe ALL_RED command also times out', () => {
    let s = createInitialJunctionState({ id: 'j-a', name: 'Junction A', nowMs: 0 });
    s = arrive(s, {
      eventId: 'e1',
      direction: 'NORTH',
      vehicleId: 'v1',
      vehicleType: 'TRUCK',
      sequenceNo: 1,
      nowMs: 1000,
      autoAck: false,
    }).state;
    const cmd1 = s.pendingCommand!.commandId;
    s = applyDomainInput(
      s,
      { type: 'TIMER_EXPIRED', kind: 'ACK_TIMEOUT', token: cmd1 },
      4000,
      fixedId,
    ).state;
    const failSafeCmdId = s.pendingCommand!.commandId;

    // Timeout on ALL_RED command leaves controllerStatus TIMED_OUT
    s = applyDomainInput(
      s,
      { type: 'TIMER_EXPIRED', kind: 'ACK_TIMEOUT', token: failSafeCmdId },
      7000,
      fixedId,
    ).state;
    expect(s.mode).toBe('DEGRADED');
    expect(s.controllerStatus).toBe('TIMED_OUT');
    expect(s.pendingCommand).toBeNull();
  });

  it('blocks RESET_FAIL_SAFE if controller is OFFLINE or actualSignals diverged', () => {
    let s = createInitialJunctionState({ id: 'j-a', name: 'Junction A', nowMs: 0 });
    s = applyDomainInput(
      s,
      {
        type: 'CONTROLLER_REPORT',
        status: 'NACK',
        actualSignals: { north: 'GREEN', south: 'GREEN', east: 'RED', west: 'RED' },
        reason: 'Relay welded',
      },
      1000,
      fixedId,
    ).state;
    expect(s.mode).toBe('DEGRADED');

    // Diverged actualSignals blocks reset
    const blocked = applyDomainInput(
      s,
      { type: 'OPERATOR_COMMAND', command: 'RESET_FAIL_SAFE' },
      1500,
      fixedId,
    );
    expect(blocked.outcome.kind).toBe('REJECTED');
    expect(blocked.outcome.statusCode).toBe(409);
  });

  it('reconciles mid-transition crash into DEGRADED fail-safe on restart', () => {
    let s = createInitialJunctionState({ id: 'j-a', name: 'Junction A', nowMs: 0 });
    s = arrive(s, {
      eventId: 'e1',
      direction: 'NORTH',
      vehicleId: 'v1',
      vehicleType: 'TRUCK',
      sequenceNo: 1,
      nowMs: 1000,
    }).state;
    s = arrive(s, {
      eventId: 'e2',
      direction: 'EAST',
      vehicleId: 'v2',
      vehicleType: 'TRUCK',
      sequenceNo: 1,
      nowMs: 2000,
    }).state;
    // Trigger NS_YELLOW at t=13000
    s = ackPending(
      applyDomainInput(s, { type: 'TIMER_EXPIRED', kind: 'MAX_GREEN' }, 13000, fixedId)
        .state,
      13050,
    );
    expect(s.phase).toBe('NS_YELLOW');

    // Simulate process crash & restart at t=20000
    const recovered = reconcileCrashRecovery(s, 20000, fixedId);
    expect(recovered.state.mode).toBe('DEGRADED');
    expect(recovered.state.desiredSignals).toEqual(ALL_RED_SIGNALS);
    expect(
      recovered.auditRecords.some((a) => a.eventType === 'CRASH_RECOVERY_INTERLOCK'),
    ).toBe(true);
  });

  it('holds ALL_RED until delayed ACK confirms ALL_RED before proceeding to GREEN', () => {
    let s = createInitialJunctionState({ id: 'j-a', name: 'Junction A', nowMs: 0 });
    s = arrive(s, {
      eventId: 'e1',
      direction: 'NORTH',
      vehicleId: 'v1',
      vehicleType: 'TRUCK',
      sequenceNo: 1,
      nowMs: 1000,
    }).state;
    s = arrive(s, {
      eventId: 'e2',
      direction: 'EAST',
      vehicleId: 'v2',
      vehicleType: 'TRUCK',
      sequenceNo: 1,
      nowMs: 2000,
    }).state;
    s = ackPending(
      applyDomainInput(s, { type: 'TIMER_EXPIRED', kind: 'MAX_GREEN' }, 13000, fixedId)
        .state,
      13050,
    );
    // YELLOW finishes at 18000 -> enters ALL_RED, ACK not sent yet
    s = applyDomainInput(
      s,
      { type: 'TIMER_EXPIRED', kind: 'PHASE_CLEARANCE' },
      18000,
      fixedId,
    ).state;
    expect(s.phase).toBe('ALL_RED');
    const allRedCmdId = s.pendingCommand!.commandId;

    // 2s ALL_RED dwell finishes at 20000, but PLC hasn't ACKed ALL_RED yet -> must stay ALL_RED!
    s = applyDomainInput(
      s,
      { type: 'TIMER_EXPIRED', kind: 'PHASE_CLEARANCE' },
      20000,
      fixedId,
    ).state;
    expect(s.phase).toBe('ALL_RED');

    // Delayed ACK (<3s timeout) arrives at 20500 -> safely proceeds to EW_GREEN!
    s = applyDomainInput(
      s,
      {
        type: 'CONTROLLER_REPORT',
        status: 'ACK',
        commandId: allRedCmdId,
        actualSignals: ALL_RED_SIGNALS,
      },
      20500,
      fixedId,
    ).state;
    expect(s.phase).toBe('EW_GREEN');
  });
});
