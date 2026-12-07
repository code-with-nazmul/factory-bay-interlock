import type { Axis, Phase, SignalsState } from '@interlock/shared';

export const ALL_RED_SIGNALS: SignalsState = {
  north: 'RED',
  south: 'RED',
  east: 'RED',
  west: 'RED',
};

export function phaseToSignals(phase: Phase): SignalsState {
  switch (phase) {
    case 'ALL_RED':
      return { ...ALL_RED_SIGNALS };
    case 'NS_GREEN':
      return { north: 'GREEN', south: 'GREEN', east: 'RED', west: 'RED' };
    case 'NS_YELLOW':
      return { north: 'YELLOW', south: 'YELLOW', east: 'RED', west: 'RED' };
    case 'EW_GREEN':
      return { north: 'RED', south: 'RED', east: 'GREEN', west: 'GREEN' };
    case 'EW_YELLOW':
      return { north: 'RED', south: 'RED', east: 'YELLOW', west: 'YELLOW' };
  }
}

export function signalsEqual(a: SignalsState, b: SignalsState): boolean {
  return (
    a.north === b.north &&
    a.south === b.south &&
    a.east === b.east &&
    a.west === b.west
  );
}

export function axisToGreenPhase(axis: Axis): Phase {
  return axis === 'NS' ? 'NS_GREEN' : 'EW_GREEN';
}

export function axisToYellowPhase(axis: Axis): Phase {
  return axis === 'NS' ? 'NS_YELLOW' : 'EW_YELLOW';
}

export function greenPhaseToAxis(phase: Phase): Axis | null {
  if (phase === 'NS_GREEN') return 'NS';
  if (phase === 'EW_GREEN') return 'EW';
  return null;
}

export function isGreenPhase(phase: Phase): boolean {
  return phase === 'NS_GREEN' || phase === 'EW_GREEN';
}

export function isYellowPhase(phase: Phase): boolean {
  return phase === 'NS_YELLOW' || phase === 'EW_YELLOW';
}

export function hasConflictingSignals(signals: SignalsState): boolean {
  const nsActive = signals.north !== 'RED' || signals.south !== 'RED';
  const ewActive = signals.east !== 'RED' || signals.west !== 'RED';
  return nsActive && ewActive;
}

export class SafetyInvariantViolationError extends Error {
  constructor(message: string) {
    super(`SAFETY INVARIANT VIOLATION: ${message}`);
    this.name = 'SafetyInvariantViolationError';
  }
}

/**
 * Runtime guard enforcing all Hard Safety Invariants before any domain state leaves the engine.
 */
export function assertSafetyInvariants(
  prevPhase: Phase,
  nextPhase: Phase,
  nextMode: string,
  desiredSignals: SignalsState,
  allRedReadyAtMs: number,
  nowMs: number,
): void {
  // 1. No conflicting greens or yellows between NS and EW
  if (hasConflictingSignals(desiredSignals)) {
    throw new SafetyInvariantViolationError(
      `Conflicting active signals across NS and EW: ${JSON.stringify(desiredSignals)}`,
    );
  }

  // Desired signals must match phase exactly
  if (!signalsEqual(desiredSignals, phaseToSignals(nextPhase))) {
    throw new SafetyInvariantViolationError(
      `Desired signals ${JSON.stringify(desiredSignals)} do not match phase ${nextPhase}`,
    );
  }

  // 2. Direct GREEN -> GREEN transitions are strictly forbidden
  if (
    (prevPhase === 'NS_GREEN' && nextPhase === 'EW_GREEN') ||
    (prevPhase === 'EW_GREEN' && nextPhase === 'NS_GREEN')
  ) {
    throw new SafetyInvariantViolationError(
      `Forbidden direct GREEN -> GREEN transition: ${prevPhase} -> ${nextPhase}`,
    );
  }

  // Outside hardware FAIL_SAFE (DEGRADED), GREEN must exit via YELLOW first
  if (nextMode !== 'DEGRADED') {
    if (
      prevPhase === 'NS_GREEN' &&
      nextPhase !== 'NS_GREEN' &&
      nextPhase !== 'NS_YELLOW'
    ) {
      throw new SafetyInvariantViolationError(
        `NS_GREEN must exit via NS_YELLOW, got ${nextPhase}`,
      );
    }
    if (
      prevPhase === 'EW_GREEN' &&
      nextPhase !== 'EW_GREEN' &&
      nextPhase !== 'EW_YELLOW'
    ) {
      throw new SafetyInvariantViolationError(
        `EW_GREEN must exit via EW_YELLOW, got ${nextPhase}`,
      );
    }
    if (prevPhase === 'NS_YELLOW' && nextPhase !== 'NS_YELLOW' && nextPhase !== 'ALL_RED') {
      throw new SafetyInvariantViolationError(
        `NS_YELLOW must transition to ALL_RED, got ${nextPhase}`,
      );
    }
    if (prevPhase === 'EW_YELLOW' && nextPhase !== 'EW_YELLOW' && nextPhase !== 'ALL_RED') {
      throw new SafetyInvariantViolationError(
        `EW_YELLOW must transition to ALL_RED, got ${nextPhase}`,
      );
    }
    if (prevPhase === 'ALL_RED' && isGreenPhase(nextPhase) && nowMs < allRedReadyAtMs) {
      throw new SafetyInvariantViolationError(
        `ALL_RED clearance dwell not satisfied (${nowMs} < ${allRedReadyAtMs}) before ${nextPhase}`,
      );
    }
  }
}
