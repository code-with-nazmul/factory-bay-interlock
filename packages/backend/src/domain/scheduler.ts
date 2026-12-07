import {
  SCHEDULER_CONSTANTS,
  TIMINGS,
  oppositeAxis,
  type Axis,
  type AxisScoreBreakdown,
  type DirectionQueues,
  type QueuedVehicle,
} from '@interlock/shared';

export function getAxisVehicles(queues: DirectionQueues, axis: Axis): QueuedVehicle[] {
  return axis === 'NS'
    ? [...queues.NORTH, ...queues.SOUTH]
    : [...queues.EAST, ...queues.WEST];
}

export function hasEmergencyOnAxis(queues: DirectionQueues, axis: Axis): boolean {
  return getAxisVehicles(queues, axis).some((v) => v.vehicleType === 'EMERGENCY');
}

export function countEmergenciesOnAxis(queues: DirectionQueues, axis: Axis): {
  count: number;
  earliestArrivedAtMs: number;
} {
  const emergencies = getAxisVehicles(queues, axis).filter(
    (v) => v.vehicleType === 'EMERGENCY',
  );
  if (emergencies.length === 0) {
    return { count: 0, earliestArrivedAtMs: Number.POSITIVE_INFINITY };
  }
  const earliestArrivedAtMs = Math.min(...emergencies.map((v) => v.arrivedAtMs));
  return { count: emergencies.length, earliestArrivedAtMs };
}

/**
 * Deterministic scoring formula:
 * Score(A) = (10 * QueueSize) + sum(PriorityWeight) + (2 * OldestWaitSec) + StarvationBonus
 */
export function computeAxisScore(
  queues: DirectionQueues,
  axis: Axis,
  nowMs: number,
  forceStarvationBonus = false,
): AxisScoreBreakdown {
  const vehicles = getAxisVehicles(queues, axis);
  const queueSize = vehicles.length;

  if (queueSize === 0) {
    return {
      axis,
      queueSize: 0,
      queuePoints: 0,
      priorityPoints: 0,
      oldestWaitSec: 0,
      waitPoints: 0,
      starvationBonus: 0,
      totalScore: 0,
    };
  }

  const queuePoints = queueSize * SCHEDULER_CONSTANTS.QUEUE_SIZE_WEIGHT;
  const priorityPoints = vehicles.reduce(
    (sum, v) => sum + SCHEDULER_CONSTANTS.PRIORITY_WEIGHTS[v.vehicleType],
    0,
  );

  const oldestArrivedMs = Math.min(...vehicles.map((v) => v.arrivedAtMs));
  const oldestWaitSec = Math.max(0, Math.floor((nowMs - oldestArrivedMs) / 1000));
  const waitPoints = oldestWaitSec * SCHEDULER_CONSTANTS.WAIT_TIME_PER_SEC_WEIGHT;

  const isStarving =
    forceStarvationBonus ||
    oldestWaitSec >= SCHEDULER_CONSTANTS.STARVATION_WAIT_THRESHOLD_SEC;
  const starvationBonus = isStarving ? SCHEDULER_CONSTANTS.STARVATION_BONUS : 0;

  return {
    axis,
    queueSize,
    queuePoints,
    priorityPoints,
    oldestWaitSec,
    waitPoints,
    starvationBonus,
    totalScore: queuePoints + priorityPoints + waitPoints + starvationBonus,
  };
}

export function computeAllScores(
  queues: DirectionQueues,
  nowMs: number,
): Record<Axis, AxisScoreBreakdown> {
  return {
    NS: computeAxisScore(queues, 'NS', nowMs),
    EW: computeAxisScore(queues, 'EW', nowMs),
  };
}

export function pickAxisFromAllRed(
  queues: DirectionQueues,
  nowMs: number,
  preferredTargetAxis: Axis | null,
): Axis | null {
  const nsCount = getAxisVehicles(queues, 'NS').length;
  const ewCount = getAxisVehicles(queues, 'EW').length;

  if (nsCount === 0 && ewCount === 0) {
    return null;
  }

  // Respect pending transition target if it still has waiting vehicles
  if (preferredTargetAxis === 'NS' && nsCount > 0) return 'NS';
  if (preferredTargetAxis === 'EW' && ewCount > 0) return 'EW';

  const nsScore = computeAxisScore(queues, 'NS', nowMs).totalScore;
  const ewScore = computeAxisScore(queues, 'EW', nowMs).totalScore;

  if (nsScore === ewScore) {
    return nsCount > 0 ? 'NS' : 'EW';
  }
  return nsScore > ewScore ? 'NS' : 'EW';
}

export type GreenDecision =
  | { action: 'HOLD'; reason: string }
  | { action: 'SWITCH_TO_OPPOSITE'; targetAxis: Axis; reason: string }
  | { action: 'GO_IDLE_ALL_RED'; reason: string };

/**
 * Evaluates whether the currently GREEN axis in AUTOMATIC mode should hold,
 * switch to the opposing axis, or safely return to idle ALL_RED.
 */
export function evaluateGreenHoldOrSwitch(params: {
  queues: DirectionQueues;
  currentAxis: Axis;
  phaseStartedAtMs: number;
  nowMs: number;
}): GreenDecision {
  const { queues, currentAxis, phaseStartedAtMs, nowMs } = params;
  const greenElapsedMs = nowMs - phaseStartedAtMs;

  if (greenElapsedMs < TIMINGS.MIN_GREEN_MS) {
    return { action: 'HOLD', reason: 'Minimum green duration not yet elapsed' };
  }

  const otherAxis = oppositeAxis(currentAxis);
  const currentCount = getAxisVehicles(queues, currentAxis).length;
  const otherCount = getAxisVehicles(queues, otherAxis).length;

  if (currentCount === 0 && otherCount === 0) {
    return { action: 'GO_IDLE_ALL_RED', reason: 'All queues empty after MIN_GREEN' };
  }

  if (currentCount === 0 && otherCount > 0) {
    return {
      action: 'SWITCH_TO_OPPOSITE',
      targetAxis: otherAxis,
      reason: `Active axis ${currentAxis} cleared while ${otherAxis} has ${otherCount} waiting`,
    };
  }

  if (otherCount === 0) {
    return { action: 'HOLD', reason: `No vehicles waiting on ${otherAxis}` };
  }

  // Both axes have waiting vehicles and MIN_GREEN has elapsed
  if (greenElapsedMs >= TIMINGS.MAX_GREEN_MS) {
    return {
      action: 'SWITCH_TO_OPPOSITE',
      targetAxis: otherAxis,
      reason: `Starvation protection: MAX_GREEN (${TIMINGS.MAX_GREEN_MS}ms) reached`,
    };
  }

  const currentScore = computeAxisScore(queues, currentAxis, nowMs).totalScore;
  const otherScore = computeAxisScore(queues, otherAxis, nowMs).totalScore;

  if (otherScore > currentScore * SCHEDULER_CONSTANTS.SWITCH_HYSTERESIS_FACTOR) {
    return {
      action: 'SWITCH_TO_OPPOSITE',
      targetAxis: otherAxis,
      reason: `${otherAxis} score (${otherScore}) exceeded ${currentAxis} (${currentScore}) x ${SCHEDULER_CONSTANTS.SWITCH_HYSTERESIS_FACTOR}`,
    };
  }

  return { action: 'HOLD', reason: 'Current axis retains priority under hysteresis' };
}

export function pickEmergencyTieBreakAxis(queues: DirectionQueues): Axis | null {
  const ns = countEmergenciesOnAxis(queues, 'NS');
  const ew = countEmergenciesOnAxis(queues, 'EW');
  if (ns.count === 0 && ew.count === 0) return null;
  if (ns.count !== ew.count) {
    return ns.count > ew.count ? 'NS' : 'EW';
  }
  if (ns.earliestArrivedAtMs !== ew.earliestArrivedAtMs) {
    return ns.earliestArrivedAtMs < ew.earliestArrivedAtMs ? 'NS' : 'EW';
  }
  return 'NS';
}
