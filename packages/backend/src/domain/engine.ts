import crypto from 'node:crypto';
import {
  TIMINGS,
  directionToAxis,
  oppositeAxis,
  type Axis,
  type Direction,
  type JunctionSnapshot,
  type PendingCommand,
  type Phase,
  type SignalsState,
} from '@interlock/shared';
import {
  ALL_RED_SIGNALS,
  assertSafetyInvariants,
  axisToGreenPhase,
  axisToYellowPhase,
  greenPhaseToAxis,
  isGreenPhase,
  isYellowPhase,
  phaseToSignals,
  signalsEqual,
} from './invariants.js';
import {
  computeAllScores,
  evaluateGreenHoldOrSwitch,
  hasEmergencyOnAxis,
  pickAxisFromAllRed,
  pickEmergencyTieBreakAxis,
} from './scheduler.js';
import type {
  DomainAuditRecord,
  DomainDecisionResult,
  DomainEffect,
  DomainInput,
  DomainJunctionState,
  DomainOutcome,
  TimerKind,
} from './types.js';

export type IdFactory = () => string;

const defaultIdFactory: IdFactory = () => crypto.randomUUID();

export function createInitialJunctionState(params: {
  id: string;
  name: string;
  description?: string | null;
  nowMs: number;
}): DomainJunctionState {
  return {
    id: params.id,
    name: params.name,
    description: params.description ?? null,
    mode: 'AUTOMATIC',
    phase: 'ALL_RED',
    pendingTargetAxis: null,
    desiredSignals: { ...ALL_RED_SIGNALS },
    actualSignals: { ...ALL_RED_SIGNALS },
    controllerStatus: 'ONLINE',
    controllerSimMode: 'AUTO_ACK',
    pendingCommand: null,
    phaseStartedAtMs: params.nowMs,
    phaseDeadlineAtMs: null,
    allRedReadyAtMs: params.nowMs,
    manualAxis: null,
    manualExpiresAtMs: null,
    emergencyAxis: null,
    emergencyStartedAtMs: null,
    queues: {
      NORTH: [],
      SOUTH: [],
      EAST: [],
      WEST: [],
    },
    vehicleRegistry: {},
    degradedReason: null,
    version: 1,
    updatedAtMs: params.nowMs,
  };
}

export function toJunctionSnapshot(
  state: DomainJunctionState,
  nowMs: number,
): JunctionSnapshot {
  return {
    id: state.id,
    name: state.name,
    description: state.description,
    mode: state.mode,
    phase: state.phase,
    pendingTargetAxis: state.pendingTargetAxis,
    desiredSignals: { ...state.desiredSignals },
    actualSignals: { ...state.actualSignals },
    signalsDiverged: !signalsEqual(state.desiredSignals, state.actualSignals),
    controllerStatus: state.controllerStatus,
    controllerSimMode: state.controllerSimMode,
    pendingCommand: state.pendingCommand ? { ...state.pendingCommand } : null,
    phaseStartedAtMs: state.phaseStartedAtMs,
    phaseDeadlineAtMs: state.phaseDeadlineAtMs,
    manualAxis: state.manualAxis,
    manualExpiresAtMs: state.manualExpiresAtMs,
    emergencyAxis: state.emergencyAxis,
    emergencyStartedAtMs: state.emergencyStartedAtMs,
    queues: {
      NORTH: state.queues.NORTH.map((v) => ({ ...v })),
      SOUTH: state.queues.SOUTH.map((v) => ({ ...v })),
      EAST: state.queues.EAST.map((v) => ({ ...v })),
      WEST: state.queues.WEST.map((v) => ({ ...v })),
    },
    queueCounts: {
      NORTH: state.queues.NORTH.length,
      SOUTH: state.queues.SOUTH.length,
      EAST: state.queues.EAST.length,
      WEST: state.queues.WEST.length,
    },
    scores: computeAllScores(state.queues, nowMs),
    degradedReason: state.degradedReason,
    version: state.version,
    updatedAtMs: state.updatedAtMs,
  };
}

interface TransitionContext {
  state: DomainJunctionState;
  effects: DomainEffect[];
  auditRecords: DomainAuditRecord[];
  nowMs: number;
  idFactory: IdFactory;
}

function cloneState(state: DomainJunctionState): DomainJunctionState {
  return {
    ...state,
    desiredSignals: { ...state.desiredSignals },
    actualSignals: { ...state.actualSignals },
    pendingCommand: state.pendingCommand
      ? {
          ...state.pendingCommand,
          targetSignals: { ...state.pendingCommand.targetSignals },
        }
      : null,
    queues: {
      NORTH: state.queues.NORTH.map((v) => ({ ...v })),
      SOUTH: state.queues.SOUTH.map((v) => ({ ...v })),
      EAST: state.queues.EAST.map((v) => ({ ...v })),
      WEST: state.queues.WEST.map((v) => ({ ...v })),
    },
    vehicleRegistry: Object.fromEntries(
      Object.entries(state.vehicleRegistry).map(([k, v]) => [k, { ...v }]),
    ),
  };
}

function addAudit(
  ctx: TransitionContext,
  eventType: DomainAuditRecord['eventType'],
  message: string,
  direction: Direction | null = null,
  metadata: Record<string, unknown> = {},
): void {
  ctx.auditRecords.push({
    eventType,
    direction,
    mode: ctx.state.mode,
    message,
    metadata,
    createdAtMs: ctx.nowMs,
  });
}

function scheduleTimer(
  ctx: TransitionContext,
  kind: TimerKind,
  fireAtMs: number,
  token?: string,
): void {
  ctx.effects.push({ type: 'SCHEDULE_TIMER', kind, fireAtMs, token });
}

function cancelTimer(ctx: TransitionContext, kind: TimerKind): void {
  ctx.effects.push({ type: 'CANCEL_TIMER', kind });
}

function cancelGreenTimers(ctx: TransitionContext): void {
  cancelTimer(ctx, 'MIN_GREEN');
  cancelTimer(ctx, 'MAX_GREEN');
  cancelTimer(ctx, 'SCHEDULER_TICK');
}

function issueControllerCommand(
  ctx: TransitionContext,
  targetPhase: Phase,
  targetSignals: SignalsState,
): void {
  const command: PendingCommand = {
    commandId: ctx.idFactory(),
    targetPhase,
    targetSignals: { ...targetSignals },
    sentAtMs: ctx.nowMs,
    deadlineAtMs: ctx.nowMs + TIMINGS.ACK_TIMEOUT_MS,
  };
  ctx.state.pendingCommand = command;
  ctx.state.controllerStatus = 'PENDING_ACK';
  ctx.effects.push({ type: 'SEND_CONTROLLER_COMMAND', command });
  scheduleTimer(ctx, 'ACK_TIMEOUT', command.deadlineAtMs, command.commandId);
  addAudit(ctx, 'CONTROLLER_COMMAND_SENT', `Sent PLC command for ${targetPhase}`, null, {
    commandId: command.commandId,
    targetPhase,
    targetSignals,
  });
}

function enterDegraded(ctx: TransitionContext, reason: string): void {
  const prevMode = ctx.state.mode;
  const prevPhase = ctx.state.phase;

  ctx.state.mode = 'DEGRADED';
  ctx.state.degradedReason = reason;
  ctx.state.pendingTargetAxis = null;
  ctx.state.manualAxis = null;
  ctx.state.manualExpiresAtMs = null;
  ctx.state.emergencyAxis = null;
  ctx.state.emergencyStartedAtMs = null;

  cancelGreenTimers(ctx);
  cancelTimer(ctx, 'PHASE_CLEARANCE');
  cancelTimer(ctx, 'MANUAL_EXPIRY');
  cancelTimer(ctx, 'EMERGENCY_MAX_HOLD');

  if (prevPhase !== 'ALL_RED') {
    ctx.state.phase = 'ALL_RED';
    ctx.state.desiredSignals = { ...ALL_RED_SIGNALS };
    ctx.state.phaseStartedAtMs = ctx.nowMs;
    ctx.state.allRedReadyAtMs = ctx.nowMs + TIMINGS.ALL_RED_MS;
    ctx.state.phaseDeadlineAtMs = null;

    if (ctx.state.controllerStatus !== 'OFFLINE') {
      cancelTimer(ctx, 'ACK_TIMEOUT');
      issueControllerCommand(ctx, 'ALL_RED', ALL_RED_SIGNALS);
    } else {
      ctx.state.pendingCommand = null;
      cancelTimer(ctx, 'ACK_TIMEOUT');
    }
  } else {
    ctx.state.phaseDeadlineAtMs = null;
  }

  if (prevMode !== 'DEGRADED') {
    addAudit(ctx, 'MODE_CHANGED', `Mode changed ${prevMode} -> DEGRADED`, null, {
      fromMode: prevMode,
      toMode: 'DEGRADED',
      reason,
    });
  }
  addAudit(ctx, 'FAIL_SAFE_ENTERED', `Entered DEGRADED fail-safe: ${reason}`, null, {
    reason,
    desiredSignals: ctx.state.desiredSignals,
    actualSignals: ctx.state.actualSignals,
  });
}

function transitionToPhase(
  ctx: TransitionContext,
  nextPhase: Phase,
  pendingTargetAxis: Axis | null,
  reason: string,
): boolean {
  const prevPhase = ctx.state.phase;

  // Cannot command non-safe phase when controller is offline
  if (ctx.state.controllerStatus === 'OFFLINE' && nextPhase !== 'ALL_RED') {
    enterDegraded(ctx, `Controller OFFLINE during transition to ${nextPhase}`);
    return false;
  }

  if (prevPhase === nextPhase && ctx.state.pendingTargetAxis === pendingTargetAxis) {
    return true;
  }

  const nextSignals = phaseToSignals(nextPhase);
  ctx.state.phase = nextPhase;
  ctx.state.desiredSignals = nextSignals;
  ctx.state.pendingTargetAxis = pendingTargetAxis;
  ctx.state.phaseStartedAtMs = ctx.nowMs;

  cancelGreenTimers(ctx);
  cancelTimer(ctx, 'PHASE_CLEARANCE');

  if (isYellowPhase(nextPhase)) {
    const deadline = ctx.nowMs + TIMINGS.YELLOW_MS;
    ctx.state.phaseDeadlineAtMs = deadline;
    scheduleTimer(ctx, 'PHASE_CLEARANCE', deadline, nextPhase);
  } else if (nextPhase === 'ALL_RED') {
    const readyAt = ctx.nowMs + TIMINGS.ALL_RED_MS;
    ctx.state.allRedReadyAtMs = readyAt;
    ctx.state.phaseDeadlineAtMs = readyAt;
    scheduleTimer(ctx, 'PHASE_CLEARANCE', readyAt, 'ALL_RED');
  } else {
    // GREEN phase
    ctx.state.phaseDeadlineAtMs = null;
    ctx.state.pendingTargetAxis = null;
    if (ctx.state.mode === 'AUTOMATIC') {
      scheduleTimer(ctx, 'MIN_GREEN', ctx.nowMs + TIMINGS.MIN_GREEN_MS);
      scheduleTimer(ctx, 'MAX_GREEN', ctx.nowMs + TIMINGS.MAX_GREEN_MS);
      scheduleTimer(ctx, 'SCHEDULER_TICK', ctx.nowMs + 1000);
    }
  }

  addAudit(ctx, 'PHASE_TRANSITION', `Phase ${prevPhase} -> ${nextPhase}: ${reason}`, null, {
    fromPhase: prevPhase,
    toPhase: nextPhase,
    pendingTargetAxis,
    reason,
  });

  if (prevPhase !== nextPhase) {
    cancelTimer(ctx, 'ACK_TIMEOUT');
    issueControllerCommand(ctx, nextPhase, nextSignals);
  }

  return true;
}

function initiateSafeSwitchToAxis(
  ctx: TransitionContext,
  targetAxis: Axis,
  reason: string,
): void {
  const { phase } = ctx.state;

  if (phase === axisToGreenPhase(targetAxis)) {
    return;
  }

  if (phase === 'ALL_RED') {
    if (ctx.nowMs >= ctx.state.allRedReadyAtMs) {
      transitionToPhase(ctx, axisToGreenPhase(targetAxis), null, reason);
    } else {
      ctx.state.pendingTargetAxis = targetAxis;
    }
    return;
  }

  if (isYellowPhase(phase)) {
    // Finish mandatory YELLOW -> ALL_RED clearance, redirecting final GREEN to targetAxis
    ctx.state.pendingTargetAxis = targetAxis;
    return;
  }

  // Currently GREEN on opposite axis -> must enter YELLOW first
  const currentAxis = greenPhaseToAxis(phase)!;
  transitionToPhase(ctx, axisToYellowPhase(currentAxis), targetAxis, reason);
}

function evaluateAutomaticMode(ctx: TransitionContext): void {
  if (ctx.state.mode !== 'AUTOMATIC') return;

  const { phase } = ctx.state;

  if (phase === 'ALL_RED') {
    if (ctx.nowMs < ctx.state.allRedReadyAtMs) {
      return;
    }
    const nextAxis = pickAxisFromAllRed(
      ctx.state.queues,
      ctx.nowMs,
      ctx.state.pendingTargetAxis,
    );
    ctx.state.pendingTargetAxis = null;
    ctx.state.phaseDeadlineAtMs = null;
    if (nextAxis !== null) {
      const scores = computeAllScores(ctx.state.queues, ctx.nowMs);
      addAudit(
        ctx,
        'SCHEDULER_DECISION',
        `Scheduler selected ${nextAxis} from ALL_RED`,
        null,
        { chosenAxis: nextAxis, scores },
      );
      transitionToPhase(
        ctx,
        axisToGreenPhase(nextAxis),
        null,
        `Scheduler selected ${nextAxis}`,
      );
    }
    return;
  }

  if (isGreenPhase(phase)) {
    const currentAxis = greenPhaseToAxis(phase)!;
    const decision = evaluateGreenHoldOrSwitch({
      queues: ctx.state.queues,
      currentAxis,
      phaseStartedAtMs: ctx.state.phaseStartedAtMs,
      nowMs: ctx.nowMs,
    });

    if (decision.action === 'SWITCH_TO_OPPOSITE') {
      addAudit(ctx, 'SCHEDULER_DECISION', decision.reason, null, {
        currentAxis,
        targetAxis: decision.targetAxis,
        scores: computeAllScores(ctx.state.queues, ctx.nowMs),
      });
      transitionToPhase(
        ctx,
        axisToYellowPhase(currentAxis),
        decision.targetAxis,
        decision.reason,
      );
    } else if (decision.action === 'GO_IDLE_ALL_RED') {
      addAudit(ctx, 'SCHEDULER_DECISION', decision.reason, null, {
        currentAxis,
        targetAxis: null,
      });
      transitionToPhase(
        ctx,
        axisToYellowPhase(currentAxis),
        null,
        decision.reason,
      );
    } else {
      // Keep periodic evaluation alive while GREEN in AUTOMATIC mode
      scheduleTimer(ctx, 'SCHEDULER_TICK', ctx.nowMs + 1000);
    }
  }
}

function handleEmergencyArrival(
  ctx: TransitionContext,
  targetAxis: Axis,
  direction: Direction,
  vehicleId: string,
): void {
  if (ctx.state.mode === 'DEGRADED') {
    addAudit(
      ctx,
      'EMERGENCY_PREEMPTION',
      `Emergency ${vehicleId} (${direction}) queued while junction in DEGRADED fail-safe`,
      direction,
      { vehicleId, targetAxis, deferred: true },
    );
    return;
  }

  if (ctx.state.mode === 'EMERGENCY') {
    if (ctx.state.emergencyAxis === targetAxis) {
      return;
    }
    // Conflicting emergency: non-interrupting FCFS lock on active emergency axis
    addAudit(
      ctx,
      'EMERGENCY_PREEMPTION',
      `Conflicting emergency ${vehicleId} (${direction}) queued behind active ${ctx.state.emergencyAxis} emergency`,
      direction,
      { vehicleId, activeEmergencyAxis: ctx.state.emergencyAxis, queuedAxis: targetAxis },
    );
    return;
  }

  // Preempt AUTOMATIC or MANUAL immediately
  const prevMode = ctx.state.mode;
  ctx.state.mode = 'EMERGENCY';
  ctx.state.manualAxis = null;
  ctx.state.manualExpiresAtMs = null;
  cancelTimer(ctx, 'MANUAL_EXPIRY');

  ctx.state.emergencyAxis = targetAxis;
  ctx.state.emergencyStartedAtMs = ctx.nowMs;
  scheduleTimer(ctx, 'EMERGENCY_MAX_HOLD', ctx.nowMs + TIMINGS.EMERGENCY_MAX_HOLD_MS);

  addAudit(
    ctx,
    'MODE_CHANGED',
    `Mode changed ${prevMode} -> EMERGENCY (${targetAxis})`,
    direction,
    { fromMode: prevMode, toMode: 'EMERGENCY', vehicleId },
  );
  addAudit(
    ctx,
    'EMERGENCY_PREEMPTION',
    `Emergency preemption triggered for ${targetAxis} by ${vehicleId}`,
    direction,
    { vehicleId, targetAxis },
  );

  initiateSafeSwitchToAxis(
    ctx,
    targetAxis,
    `Emergency preemption for ${targetAxis}`,
  );
}

function handleTelemetry(
  ctx: TransitionContext,
  input: Extract<DomainInput, { type: 'TELEMETRY' }>,
): DomainOutcome {
  const { eventId, direction, vehicleId, vehicleType, eventType, sequenceNo, clientTimestamp } =
    input;
  const existing = ctx.state.vehicleRegistry[vehicleId];

  if (existing && sequenceNo <= existing.lastSequenceNo) {
    addAudit(
      ctx,
      'TELEMETRY_STALE_IGNORED',
      `Ignored out-of-order/stale ${eventType} for ${vehicleId} (seq ${sequenceNo} <= ${existing.lastSequenceNo})`,
      direction,
      { eventId, vehicleId, sequenceNo, lastSequenceNo: existing.lastSequenceNo },
    );
    return { kind: 'STALE_IGNORED' };
  }

  if (eventType === 'VEHICLE_CLEARED') {
    if (!existing || !existing.isActive) {
      ctx.state.vehicleRegistry[vehicleId] = {
        lastSequenceNo: sequenceNo,
        isActive: false,
        direction,
        vehicleType,
        arrivedAtMs: existing?.arrivedAtMs ?? ctx.nowMs,
      };
      addAudit(
        ctx,
        'TELEMETRY_ANOMALY',
        `Clamped VEHICLE_CLEARED for non-active ${vehicleId} (seq ${sequenceNo}); queue remains >= 0`,
        direction,
        { eventId, vehicleId, sequenceNo },
      );
      return { kind: 'CLAMPED_NOOP' };
    }

    if (existing.direction !== direction) {
      ctx.state.vehicleRegistry[vehicleId] = {
        ...existing,
        lastSequenceNo: sequenceNo,
      };
      addAudit(
        ctx,
        'TELEMETRY_ANOMALY',
        `Ignored VEHICLE_CLEARED direction mismatch for ${vehicleId} (expected ${existing.direction}, got ${direction})`,
        direction,
        { eventId, vehicleId, expectedDirection: existing.direction, gotDirection: direction },
      );
      return { kind: 'CLAMPED_NOOP' };
    }

    ctx.state.queues[direction] = ctx.state.queues[direction].filter(
      (v) => v.vehicleId !== vehicleId,
    );
    ctx.state.vehicleRegistry[vehicleId] = {
      ...existing,
      lastSequenceNo: sequenceNo,
      isActive: false,
    };

    addAudit(
      ctx,
      'TELEMETRY_ACCEPTED',
      `Vehicle ${vehicleId} (${existing.vehicleType}) cleared ${direction}`,
      direction,
      { eventId, vehicleId, vehicleType: existing.vehicleType, sequenceNo, clientTimestamp },
    );

    if (ctx.state.mode === 'EMERGENCY' && ctx.state.emergencyAxis) {
      const activeAxis = ctx.state.emergencyAxis;
      if (!hasEmergencyOnAxis(ctx.state.queues, activeAxis)) {
        const other = oppositeAxis(activeAxis);
        if (hasEmergencyOnAxis(ctx.state.queues, other)) {
          ctx.state.emergencyAxis = other;
          ctx.state.emergencyStartedAtMs = ctx.nowMs;
          scheduleTimer(
            ctx,
            'EMERGENCY_MAX_HOLD',
            ctx.nowMs + TIMINGS.EMERGENCY_MAX_HOLD_MS,
          );
          addAudit(
            ctx,
            'EMERGENCY_CLEARED',
            `Emergency cleared on ${activeAxis}; switching to waiting emergency on ${other}`,
            direction,
            { clearedAxis: activeAxis, nextEmergencyAxis: other },
          );
          initiateSafeSwitchToAxis(
            ctx,
            other,
            `Conflicting emergency handoff to ${other}`,
          );
        } else {
          ctx.state.mode = 'AUTOMATIC';
          ctx.state.emergencyAxis = null;
          ctx.state.emergencyStartedAtMs = null;
          cancelTimer(ctx, 'EMERGENCY_MAX_HOLD');
          addAudit(
            ctx,
            'EMERGENCY_CLEARED',
            `All emergencies cleared on ${activeAxis}; returning to AUTOMATIC`,
            direction,
            { clearedAxis: activeAxis },
          );
          addAudit(ctx, 'MODE_CHANGED', 'Mode changed EMERGENCY -> AUTOMATIC', direction, {
            fromMode: 'EMERGENCY',
            toMode: 'AUTOMATIC',
          });
          evaluateAutomaticMode(ctx);
        }
      }
    } else if (ctx.state.mode === 'AUTOMATIC') {
      evaluateAutomaticMode(ctx);
    }

    return { kind: 'TELEMETRY_ACCEPTED' };
  }

  // VEHICLE_ARRIVED
  if (existing?.isActive) {
    ctx.state.vehicleRegistry[vehicleId] = {
      ...existing,
      lastSequenceNo: sequenceNo,
    };
    addAudit(
      ctx,
      'TELEMETRY_ANOMALY',
      `Ignored duplicate active VEHICLE_ARRIVED for ${vehicleId} (seq ${sequenceNo})`,
      direction,
      { eventId, vehicleId, sequenceNo },
    );
    return { kind: 'CLAMPED_NOOP' };
  }

  ctx.state.queues[direction].push({
    vehicleId,
    vehicleType,
    direction,
    arrivedAtMs: ctx.nowMs,
    lastSequenceNo: sequenceNo,
  });
  ctx.state.vehicleRegistry[vehicleId] = {
    lastSequenceNo: sequenceNo,
    isActive: true,
    direction,
    vehicleType,
    arrivedAtMs: ctx.nowMs,
  };

  addAudit(
    ctx,
    'TELEMETRY_ACCEPTED',
    `Vehicle ${vehicleId} (${vehicleType}) arrived at ${direction}`,
    direction,
    { eventId, vehicleId, vehicleType, sequenceNo, clientTimestamp },
  );

  if (vehicleType === 'EMERGENCY') {
    handleEmergencyArrival(ctx, directionToAxis(direction), direction, vehicleId);
  } else if (ctx.state.mode === 'AUTOMATIC') {
    evaluateAutomaticMode(ctx);
  }

  return { kind: 'TELEMETRY_ACCEPTED' };
}

function handleOperatorCommand(
  ctx: TransitionContext,
  input: Extract<DomainInput, { type: 'OPERATOR_COMMAND' }>,
): DomainOutcome {
  const { command, operatorId, reason } = input;

  if (command === 'RESET_FAIL_SAFE') {
    if (ctx.state.mode !== 'DEGRADED') {
      addAudit(ctx, 'COMMAND_REJECTED', 'RESET_FAIL_SAFE rejected: junction is not DEGRADED', null, {
        command,
        mode: ctx.state.mode,
      });
      return {
        kind: 'REJECTED',
        statusCode: 409,
        reason: 'Junction is not in DEGRADED mode',
      };
    }
    if (ctx.state.controllerStatus === 'OFFLINE') {
      addAudit(ctx, 'COMMAND_REJECTED', 'RESET_FAIL_SAFE rejected: controller is OFFLINE', null, {
        command,
      });
      return {
        kind: 'REJECTED',
        statusCode: 409,
        reason: 'Cannot reset fail-safe while controller is OFFLINE',
      };
    }
    if (ctx.state.pendingCommand !== null) {
      addAudit(
        ctx,
        'COMMAND_REJECTED',
        'RESET_FAIL_SAFE rejected: pending controller command still unacknowledged',
        null,
        { command, pendingCommandId: ctx.state.pendingCommand.commandId },
      );
      return {
        kind: 'REJECTED',
        statusCode: 409,
        reason: 'Pending controller command has not been acknowledged yet',
      };
    }
    if (!signalsEqual(ctx.state.actualSignals, ALL_RED_SIGNALS)) {
      addAudit(
        ctx,
        'COMMAND_REJECTED',
        'RESET_FAIL_SAFE rejected: actual signals are not confirmed ALL_RED',
        null,
        { command, actualSignals: ctx.state.actualSignals },
      );
      return {
        kind: 'REJECTED',
        statusCode: 409,
        reason: 'Controller has not confirmed actual signals are ALL_RED',
      };
    }

    ctx.state.mode = 'AUTOMATIC';
    ctx.state.degradedReason = null;
    ctx.state.controllerStatus = 'ONLINE';
    addAudit(ctx, 'FAIL_SAFE_RESET', 'Operator reset DEGRADED fail-safe to AUTOMATIC', null, {
      operatorId,
      reason,
    });
    addAudit(ctx, 'MODE_CHANGED', 'Mode changed DEGRADED -> AUTOMATIC', null, {
      fromMode: 'DEGRADED',
      toMode: 'AUTOMATIC',
    });

    if (ctx.nowMs < ctx.state.allRedReadyAtMs) {
      ctx.state.phaseDeadlineAtMs = ctx.state.allRedReadyAtMs;
      scheduleTimer(ctx, 'PHASE_CLEARANCE', ctx.state.allRedReadyAtMs, 'ALL_RED');
    }

    // If emergencies were queued while degraded, honor them immediately (or once ALL_RED dwell finishes)
    const emergencyAxis = pickEmergencyTieBreakAxis(ctx.state.queues);
    if (emergencyAxis !== null) {
      handleEmergencyArrival(
        ctx,
        emergencyAxis,
        emergencyAxis === 'NS' ? 'NORTH' : 'EAST',
        'queued-emergency',
      );
    } else {
      evaluateAutomaticMode(ctx);
    }

    return { kind: 'APPLIED' };
  }

  if (command === 'RETURN_TO_AUTOMATIC') {
    if (ctx.state.mode === 'DEGRADED' || ctx.state.mode === 'EMERGENCY') {
      addAudit(
        ctx,
        'COMMAND_REJECTED',
        `RETURN_TO_AUTOMATIC rejected while in ${ctx.state.mode}`,
        null,
        { command, mode: ctx.state.mode },
      );
      return {
        kind: 'REJECTED',
        statusCode: 409,
        reason: `Cannot return to AUTOMATIC while in ${ctx.state.mode} mode`,
      };
    }

    const prevMode = ctx.state.mode;
    ctx.state.mode = 'AUTOMATIC';
    ctx.state.manualAxis = null;
    ctx.state.manualExpiresAtMs = null;
    cancelTimer(ctx, 'MANUAL_EXPIRY');

    addAudit(ctx, 'OPERATOR_COMMAND', 'Operator returned junction to AUTOMATIC', null, {
      command,
      operatorId,
      reason,
    });
    if (prevMode !== 'AUTOMATIC') {
      addAudit(ctx, 'MODE_CHANGED', `Mode changed ${prevMode} -> AUTOMATIC`, null, {
        fromMode: prevMode,
        toMode: 'AUTOMATIC',
      });
    }

    if (isGreenPhase(ctx.state.phase)) {
      scheduleTimer(ctx, 'MIN_GREEN', ctx.state.phaseStartedAtMs + TIMINGS.MIN_GREEN_MS);
      scheduleTimer(ctx, 'MAX_GREEN', ctx.state.phaseStartedAtMs + TIMINGS.MAX_GREEN_MS);
      scheduleTimer(ctx, 'SCHEDULER_TICK', ctx.nowMs + 1000);
    }
    evaluateAutomaticMode(ctx);
    return { kind: 'APPLIED' };
  }

  // MANUAL_GREEN_REQUEST
  const targetAxis: Axis | undefined =
    input.axis ?? (input.direction ? directionToAxis(input.direction) : undefined);
  if (!targetAxis) {
    return {
      kind: 'REJECTED',
      statusCode: 400,
      reason: 'MANUAL_GREEN_REQUEST requires axis or direction',
    };
  }

  if (ctx.state.mode === 'DEGRADED' || ctx.state.mode === 'EMERGENCY') {
    addAudit(
      ctx,
      'COMMAND_REJECTED',
      `MANUAL_GREEN_REQUEST (${targetAxis}) rejected in ${ctx.state.mode} mode`,
      input.direction ?? null,
      { command, targetAxis, mode: ctx.state.mode },
    );
    return {
      kind: 'REJECTED',
      statusCode: 409,
      reason: `Manual override blocked while in ${ctx.state.mode} mode`,
    };
  }

  // Reject conflicting commands while a YELLOW or ALL_RED clearance transition is underway
  const inClearance =
    isYellowPhase(ctx.state.phase) ||
    (ctx.state.phase === 'ALL_RED' && ctx.nowMs < ctx.state.allRedReadyAtMs);
  if (inClearance) {
    addAudit(
      ctx,
      'COMMAND_REJECTED',
      `MANUAL_GREEN_REQUEST (${targetAxis}) rejected: clearance transition in progress`,
      input.direction ?? null,
      { command, targetAxis, phase: ctx.state.phase },
    );
    return {
      kind: 'REJECTED',
      statusCode: 409,
      reason: `Clearance transition (${ctx.state.phase}) in progress; retry after clearance completes`,
    };
  }

  const prevMode = ctx.state.mode;
  ctx.state.mode = 'MANUAL';
  ctx.state.manualAxis = targetAxis;
  ctx.state.manualExpiresAtMs = ctx.nowMs + TIMINGS.MANUAL_TTL_MS;
  scheduleTimer(ctx, 'MANUAL_EXPIRY', ctx.state.manualExpiresAtMs);
  cancelGreenTimers(ctx);

  addAudit(
    ctx,
    'OPERATOR_COMMAND',
    `Manual green requested for ${targetAxis} (TTL 60s)`,
    input.direction ?? null,
    { command, targetAxis, operatorId, reason, expiresAtMs: ctx.state.manualExpiresAtMs },
  );
  if (prevMode !== 'MANUAL') {
    addAudit(ctx, 'MODE_CHANGED', `Mode changed ${prevMode} -> MANUAL (${targetAxis})`, null, {
      fromMode: prevMode,
      toMode: 'MANUAL',
      targetAxis,
    });
  }

  initiateSafeSwitchToAxis(ctx, targetAxis, `Manual override for ${targetAxis}`);
  return { kind: 'APPLIED' };
}

function handleControllerReport(
  ctx: TransitionContext,
  input: Extract<DomainInput, { type: 'CONTROLLER_REPORT' }>,
): DomainOutcome {
  const { status, commandId, actualSignals, reason } = input;

  if (status === 'OFFLINE') {
    ctx.state.controllerStatus = 'OFFLINE';
    addAudit(ctx, 'CONTROLLER_OFFLINE', 'PLC controller reported OFFLINE', null, { reason });
    enterDegraded(ctx, reason ?? 'Controller went OFFLINE');
    return { kind: 'APPLIED' };
  }

  if (status === 'ONLINE') {
    ctx.state.controllerStatus = ctx.state.pendingCommand ? 'PENDING_ACK' : 'ONLINE';
    if (actualSignals) {
      ctx.state.actualSignals = { ...actualSignals };
    }
    addAudit(ctx, 'CONTROLLER_ONLINE', 'PLC controller reported ONLINE', null, {
      actualSignals: ctx.state.actualSignals,
      reason,
    });
    if (
      ctx.state.mode !== 'DEGRADED' &&
      !signalsEqual(ctx.state.actualSignals, ctx.state.desiredSignals)
    ) {
      enterDegraded(ctx, 'Controller came ONLINE with diverged actual signals');
    }
    return { kind: 'APPLIED' };
  }

  if (status === 'NACK') {
    cancelTimer(ctx, 'ACK_TIMEOUT');
    ctx.state.controllerStatus = 'NACKED';
    if (actualSignals) {
      ctx.state.actualSignals = { ...actualSignals };
    }
    ctx.state.pendingCommand = null;
    addAudit(ctx, 'CONTROLLER_NACK', `PLC controller NACKed command: ${reason ?? 'NACK'}`, null, {
      commandId,
      reason,
      actualSignals: ctx.state.actualSignals,
    });
    enterDegraded(ctx, reason ?? 'Controller rejected command (NACK)');
    return { kind: 'APPLIED' };
  }

  // status === 'ACK'
  const pending = ctx.state.pendingCommand;
  const matchesPending =
    pending !== null && (commandId === undefined || commandId === pending.commandId);

  if (!matchesPending) {
    // Late or unsolicited ACK: update actualSignals if provided, never clear newer pending command or exit DEGRADED
    if (actualSignals) {
      ctx.state.actualSignals = { ...actualSignals };
    } else if (ctx.state.mode === 'DEGRADED' && pending === null) {
      ctx.state.actualSignals = { ...ALL_RED_SIGNALS };
    }
    if (ctx.state.controllerStatus === 'TIMED_OUT' || ctx.state.controllerStatus === 'NACKED' || ctx.state.controllerStatus === 'OFFLINE') {
      if (pending === null) {
        ctx.state.controllerStatus = 'ONLINE';
      }
    }
    addAudit(
      ctx,
      'CONTROLLER_ACK',
      `Received late/uncorrelated PLC ACK${commandId ? ` (${commandId})` : ''}`,
      null,
      {
        commandId,
        pendingCommandId: pending?.commandId ?? null,
        actualSignals: ctx.state.actualSignals,
      },
    );
    return { kind: 'APPLIED' };
  }

  cancelTimer(ctx, 'ACK_TIMEOUT');
  const confirmedSignals = actualSignals ?? pending.targetSignals;
  ctx.state.actualSignals = { ...confirmedSignals };
  ctx.state.pendingCommand = null;
  ctx.state.controllerStatus = 'ONLINE';

  addAudit(ctx, 'CONTROLLER_ACK', `PLC ACKed command ${pending.commandId} (${pending.targetPhase})`, null, {
    commandId: pending.commandId,
    targetPhase: pending.targetPhase,
    actualSignals: confirmedSignals,
  });

  if (!signalsEqual(confirmedSignals, ctx.state.desiredSignals)) {
    enterDegraded(
      ctx,
      `Actual signals diverged from desired signals after ACK (cmd ${pending.commandId})`,
    );
    return { kind: 'APPLIED' };
  }

  // If ALL_RED dwell already finished while waiting for this ACK, proceed safely now
  if (
    ctx.state.phase === 'ALL_RED' &&
    ctx.state.mode !== 'DEGRADED' &&
    ctx.nowMs >= ctx.state.allRedReadyAtMs
  ) {
    completeAllRedClearance(ctx);
  }

  return { kind: 'APPLIED' };
}

function completeAllRedClearance(ctx: TransitionContext): void {
  ctx.state.phaseDeadlineAtMs = null;

  if (ctx.state.mode === 'EMERGENCY') {
    const activeAxis = ctx.state.emergencyAxis;
    if (activeAxis && hasEmergencyOnAxis(ctx.state.queues, activeAxis)) {
      transitionToPhase(
        ctx,
        axisToGreenPhase(activeAxis),
        null,
        `ALL_RED clearance complete for emergency ${activeAxis}`,
      );
    } else {
      const other = activeAxis
        ? oppositeAxis(activeAxis)
        : pickEmergencyTieBreakAxis(ctx.state.queues);
      if (other && hasEmergencyOnAxis(ctx.state.queues, other)) {
        ctx.state.emergencyAxis = other;
        ctx.state.emergencyStartedAtMs = ctx.nowMs;
        transitionToPhase(
          ctx,
          axisToGreenPhase(other),
          null,
          `ALL_RED clearance complete for emergency ${other}`,
        );
      } else {
        ctx.state.mode = 'AUTOMATIC';
        ctx.state.emergencyAxis = null;
        ctx.state.emergencyStartedAtMs = null;
        cancelTimer(ctx, 'EMERGENCY_MAX_HOLD');
        addAudit(
          ctx,
          'MODE_CHANGED',
          'Mode changed EMERGENCY -> AUTOMATIC (cleared mid-transition)',
          null,
          { fromMode: 'EMERGENCY', toMode: 'AUTOMATIC' },
        );
        evaluateAutomaticMode(ctx);
      }
    }
    return;
  }

  if (ctx.state.mode === 'MANUAL') {
    if (ctx.state.manualAxis) {
      transitionToPhase(
        ctx,
        axisToGreenPhase(ctx.state.manualAxis),
        null,
        `ALL_RED clearance complete for MANUAL ${ctx.state.manualAxis}`,
      );
    }
    return;
  }

  evaluateAutomaticMode(ctx);
}

function handleTimerExpired(
  ctx: TransitionContext,
  input: Extract<DomainInput, { type: 'TIMER_EXPIRED' }>,
): DomainOutcome {
  switch (input.kind) {
    case 'ACK_TIMEOUT': {
      if (
        ctx.state.pendingCommand &&
        (input.token === undefined || input.token === ctx.state.pendingCommand.commandId)
      ) {
        const timedOutId = ctx.state.pendingCommand.commandId;
        ctx.state.controllerStatus = 'TIMED_OUT';
        ctx.state.pendingCommand = null;
        addAudit(
          ctx,
          'CONTROLLER_TIMEOUT',
          `Controller ACK timed out (> ${TIMINGS.ACK_TIMEOUT_MS}ms) for command ${timedOutId}`,
          null,
          { commandId: timedOutId },
        );
        enterDegraded(ctx, `Controller ACK timeout (> ${TIMINGS.ACK_TIMEOUT_MS}ms)`);
      }
      return { kind: 'APPLIED' };
    }

    case 'PHASE_CLEARANCE': {
      if (ctx.state.mode === 'DEGRADED') {
        ctx.state.phaseDeadlineAtMs = null;
        return { kind: 'APPLIED' };
      }

      if (isYellowPhase(ctx.state.phase)) {
        if (ctx.state.phaseDeadlineAtMs && ctx.nowMs < ctx.state.phaseDeadlineAtMs) {
          return { kind: 'APPLIED' };
        }
        transitionToPhase(
          ctx,
          'ALL_RED',
          ctx.state.pendingTargetAxis,
          'YELLOW clearance complete',
        );
        return { kind: 'APPLIED' };
      }

      if (ctx.state.phase === 'ALL_RED') {
        if (ctx.nowMs < ctx.state.allRedReadyAtMs) {
          return { kind: 'APPLIED' };
        }
        // Do not advance from ALL_RED to GREEN until PLC confirms ALL_RED
        if (ctx.state.pendingCommand !== null) {
          return { kind: 'APPLIED' };
        }
        completeAllRedClearance(ctx);
        return { kind: 'APPLIED' };
      }

      return { kind: 'APPLIED' };
    }

    case 'MIN_GREEN':
    case 'MAX_GREEN':
    case 'SCHEDULER_TICK': {
      evaluateAutomaticMode(ctx);
      return { kind: 'APPLIED' };
    }

    case 'MANUAL_EXPIRY': {
      if (ctx.state.mode === 'MANUAL') {
        ctx.state.mode = 'AUTOMATIC';
        ctx.state.manualAxis = null;
        ctx.state.manualExpiresAtMs = null;
        addAudit(ctx, 'MODE_CHANGED', 'Manual override TTL expired -> AUTOMATIC', null, {
          fromMode: 'MANUAL',
          toMode: 'AUTOMATIC',
        });
        if (isGreenPhase(ctx.state.phase)) {
          scheduleTimer(ctx, 'MIN_GREEN', ctx.state.phaseStartedAtMs + TIMINGS.MIN_GREEN_MS);
          scheduleTimer(ctx, 'MAX_GREEN', ctx.state.phaseStartedAtMs + TIMINGS.MAX_GREEN_MS);
          scheduleTimer(ctx, 'SCHEDULER_TICK', ctx.nowMs + 1000);
        }
        evaluateAutomaticMode(ctx);
      }
      return { kind: 'APPLIED' };
    }

    case 'EMERGENCY_MAX_HOLD': {
      if (ctx.state.mode === 'EMERGENCY' && ctx.state.emergencyAxis) {
        const other = oppositeAxis(ctx.state.emergencyAxis);
        if (hasEmergencyOnAxis(ctx.state.queues, other)) {
          const prevAxis = ctx.state.emergencyAxis;
          ctx.state.emergencyAxis = other;
          ctx.state.emergencyStartedAtMs = ctx.nowMs;
          scheduleTimer(
            ctx,
            'EMERGENCY_MAX_HOLD',
            ctx.nowMs + TIMINGS.EMERGENCY_MAX_HOLD_MS,
          );
          addAudit(
            ctx,
            'EMERGENCY_PREEMPTION',
            `Emergency max-hold (${TIMINGS.EMERGENCY_MAX_HOLD_MS}ms) reached on ${prevAxis}; yielding to waiting emergency on ${other}`,
            null,
            { fromAxis: prevAxis, toAxis: other },
          );
          initiateSafeSwitchToAxis(
            ctx,
            other,
            `Emergency max-hold yield to ${other}`,
          );
        } else {
          scheduleTimer(
            ctx,
            'EMERGENCY_MAX_HOLD',
            ctx.nowMs + TIMINGS.EMERGENCY_MAX_HOLD_MS,
          );
        }
      }
      return { kind: 'APPLIED' };
    }
  }
}

export function applyDomainInput(
  prevState: DomainJunctionState,
  input: DomainInput,
  nowMs: number,
  idFactory: IdFactory = defaultIdFactory,
): DomainDecisionResult {
  const nextState = cloneState(prevState);
  nextState.updatedAtMs = nowMs;

  const ctx: TransitionContext = {
    state: nextState,
    effects: [],
    auditRecords: [],
    nowMs,
    idFactory,
  };

  let outcome: DomainOutcome;
  switch (input.type) {
    case 'TELEMETRY':
      outcome = handleTelemetry(ctx, input);
      break;
    case 'OPERATOR_COMMAND':
      outcome = handleOperatorCommand(ctx, input);
      break;
    case 'CONTROLLER_REPORT':
      outcome = handleControllerReport(ctx, input);
      break;
    case 'TIMER_EXPIRED':
      outcome = handleTimerExpired(ctx, input);
      break;
  }

  assertSafetyInvariants(
    prevState.phase,
    ctx.state.phase,
    ctx.state.mode,
    ctx.state.desiredSignals,
    ctx.state.allRedReadyAtMs,
    nowMs,
  );

  return {
    state: ctx.state,
    effects: ctx.effects,
    auditRecords: ctx.auditRecords,
    outcome,
  };
}

/**
 * Pure crash-recovery reconciliation executed on server restart for each persisted junction.
 * Any junction interrupted mid-transition or with an unacknowledged command enters DEGRADED (ALL_RED).
 */
export function reconcileCrashRecovery(
  prevState: DomainJunctionState,
  nowMs: number,
  idFactory: IdFactory = defaultIdFactory,
): DomainDecisionResult {
  const nextState = cloneState(prevState);
  nextState.updatedAtMs = nowMs;

  const ctx: TransitionContext = {
    state: nextState,
    effects: [],
    auditRecords: [],
    nowMs,
    idFactory,
  };

  if (nextState.mode === 'DEGRADED') {
    nextState.phaseDeadlineAtMs = null;
    addAudit(
      ctx,
      'CRASH_RECOVERY_INTERLOCK',
      'Recovered junction in existing DEGRADED fail-safe state',
    );
    return {
      state: ctx.state,
      effects: ctx.effects,
      auditRecords: ctx.auditRecords,
      outcome: { kind: 'APPLIED' },
    };
  }

  const interruptedMidTransition =
    isYellowPhase(nextState.phase) ||
    (nextState.phase === 'ALL_RED' && nextState.pendingTargetAxis !== null) ||
    nextState.pendingCommand !== null ||
    !signalsEqual(nextState.desiredSignals, nextState.actualSignals);

  if (interruptedMidTransition) {
    const reason =
      'Crash recovery interlock: process restarted mid-transition or with unconfirmed controller state';
    addAudit(ctx, 'CRASH_RECOVERY_INTERLOCK', reason, null, {
      prevPhase: prevState.phase,
      pendingTargetAxis: prevState.pendingTargetAxis,
      hadPendingCommand: prevState.pendingCommand !== null,
    });
    enterDegraded(ctx, reason);
  } else if (nextState.mode === 'MANUAL') {
    if (nextState.manualExpiresAtMs !== null && nowMs >= nextState.manualExpiresAtMs) {
      handleTimerExpired(ctx, { type: 'TIMER_EXPIRED', kind: 'MANUAL_EXPIRY' });
    } else if (nextState.manualExpiresAtMs !== null) {
      scheduleTimer(ctx, 'MANUAL_EXPIRY', nextState.manualExpiresAtMs);
    }
    addAudit(ctx, 'CRASH_RECOVERY_INTERLOCK', 'Recovered stable MANUAL junction state');
  } else if (nextState.mode === 'EMERGENCY') {
    const activeAxis = nextState.emergencyAxis;
    if (!activeAxis || !hasEmergencyOnAxis(nextState.queues, activeAxis)) {
      nextState.mode = 'AUTOMATIC';
      nextState.emergencyAxis = null;
      nextState.emergencyStartedAtMs = null;
      evaluateAutomaticMode(ctx);
    } else {
      scheduleTimer(
        ctx,
        'EMERGENCY_MAX_HOLD',
        (nextState.emergencyStartedAtMs ?? nowMs) + TIMINGS.EMERGENCY_MAX_HOLD_MS,
      );
    }
    addAudit(ctx, 'CRASH_RECOVERY_INTERLOCK', 'Recovered EMERGENCY junction state');
  } else {
    // Stable AUTOMATIC mode
    if (isGreenPhase(nextState.phase)) {
      scheduleTimer(
        ctx,
        'MIN_GREEN',
        Math.max(nowMs, nextState.phaseStartedAtMs + TIMINGS.MIN_GREEN_MS),
      );
      scheduleTimer(
        ctx,
        'MAX_GREEN',
        Math.max(nowMs, nextState.phaseStartedAtMs + TIMINGS.MAX_GREEN_MS),
      );
      scheduleTimer(ctx, 'SCHEDULER_TICK', nowMs + 1000);
      evaluateAutomaticMode(ctx);
    } else if (nextState.phase === 'ALL_RED') {
      if (nowMs < nextState.allRedReadyAtMs) {
        scheduleTimer(ctx, 'PHASE_CLEARANCE', nextState.allRedReadyAtMs, 'ALL_RED');
      } else {
        evaluateAutomaticMode(ctx);
      }
    }
    addAudit(ctx, 'CRASH_RECOVERY_INTERLOCK', 'Recovered stable AUTOMATIC junction state');
  }

  assertSafetyInvariants(
    prevState.phase,
    ctx.state.phase,
    ctx.state.mode,
    ctx.state.desiredSignals,
    ctx.state.allRedReadyAtMs,
    nowMs,
  );

  return {
    state: ctx.state,
    effects: ctx.effects,
    auditRecords: ctx.auditRecords,
    outcome: { kind: 'APPLIED' },
  };
}
