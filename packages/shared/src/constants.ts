import type { Axis, Direction, VehicleType } from './types.js';

/** Global immutable safety and scheduling timings (in milliseconds). */
export const TIMINGS = {
  YELLOW_MS: 5_000,
  ALL_RED_MS: 2_000,
  MIN_GREEN_MS: 5_000,
  MAX_GREEN_MS: 12_000,
  ACK_TIMEOUT_MS: 3_000,
  MANUAL_TTL_MS: 60_000,
  EMERGENCY_MAX_HOLD_MS: 45_000,
  AUTO_ACK_LATENCY_MS: 150,
} as const;

/** Deterministic scoring weights for AUTOMATIC phase scheduling. */
export const SCHEDULER_CONSTANTS = {
  QUEUE_SIZE_WEIGHT: 10,
  WAIT_TIME_PER_SEC_WEIGHT: 2,
  STARVATION_WAIT_THRESHOLD_SEC: 12,
  STARVATION_BONUS: 500,
  SWITCH_HYSTERESIS_FACTOR: 1.25,
  PRIORITY_WEIGHTS: {
    EMPLOYEE_VEHICLE: 5,
    FORKLIFT: 15,
    TRUCK: 30,
    EMERGENCY: 1000,
  } satisfies Record<VehicleType, number>,
} as const;

export const DIRECTIONS: readonly Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
export const AXES: readonly Axis[] = ['NS', 'EW'] as const;
export const VEHICLE_TYPES: readonly VehicleType[] = [
  'EMERGENCY',
  'TRUCK',
  'FORKLIFT',
  'EMPLOYEE_VEHICLE',
] as const;

export const DEFAULT_JUNCTION_ID = 'junction-a';

export function directionToAxis(direction: Direction): Axis {
  return direction === 'NORTH' || direction === 'SOUTH' ? 'NS' : 'EW';
}

export function oppositeAxis(axis: Axis): Axis {
  return axis === 'NS' ? 'EW' : 'NS';
}
