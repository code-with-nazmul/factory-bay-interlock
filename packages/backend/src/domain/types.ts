import type {
  AuditEventType,
  Axis,
  ControllerAckStatus,
  ControllerSimMode,
  ControllerStatus,
  Direction,
  DirectionQueues,
  JunctionMode,
  OperatorCommandType,
  PendingCommand,
  Phase,
  SignalsState,
  TelemetryEventType,
  VehicleType,
} from '@interlock/shared';

export type TimerKind =
  | 'PHASE_CLEARANCE'
  | 'MIN_GREEN'
  | 'MAX_GREEN'
  | 'SCHEDULER_TICK'
  | 'ACK_TIMEOUT'
  | 'MANUAL_EXPIRY'
  | 'EMERGENCY_MAX_HOLD';

export interface VehicleSequenceRecord {
  lastSequenceNo: number;
  isActive: boolean;
  direction: Direction;
  vehicleType: VehicleType;
  arrivedAtMs: number;
}

export interface DomainJunctionState {
  id: string;
  name: string;
  description: string | null;
  mode: JunctionMode;
  phase: Phase;
  pendingTargetAxis: Axis | null;
  desiredSignals: SignalsState;
  actualSignals: SignalsState;
  controllerStatus: ControllerStatus;
  controllerSimMode: ControllerSimMode;
  pendingCommand: PendingCommand | null;
  phaseStartedAtMs: number;
  phaseDeadlineAtMs: number | null;
  allRedReadyAtMs: number;
  manualAxis: Axis | null;
  manualExpiresAtMs: number | null;
  emergencyAxis: Axis | null;
  emergencyStartedAtMs: number | null;
  queues: DirectionQueues;
  vehicleRegistry: Record<string, VehicleSequenceRecord>;
  degradedReason: string | null;
  version: number;
  updatedAtMs: number;
}

export type DomainEffect =
  | { type: 'SEND_CONTROLLER_COMMAND'; command: PendingCommand }
  | { type: 'SCHEDULE_TIMER'; kind: TimerKind; fireAtMs: number; token?: string }
  | { type: 'CANCEL_TIMER'; kind: TimerKind };

export interface DomainAuditRecord {
  eventType: AuditEventType;
  direction: Direction | null;
  mode: JunctionMode;
  message: string;
  metadata: Record<string, unknown>;
  createdAtMs: number;
}

export type DomainInput =
  | {
      type: 'TELEMETRY';
      eventId: string;
      direction: Direction;
      vehicleId: string;
      vehicleType: VehicleType;
      eventType: TelemetryEventType;
      sequenceNo: number;
      clientTimestamp: string | number;
    }
  | {
      type: 'OPERATOR_COMMAND';
      command: OperatorCommandType;
      axis?: Axis;
      direction?: Direction;
      operatorId?: string;
      reason?: string;
    }
  | {
      type: 'CONTROLLER_REPORT';
      status: ControllerAckStatus;
      commandId?: string;
      actualSignals?: SignalsState;
      reason?: string;
    }
  | {
      type: 'TIMER_EXPIRED';
      kind: TimerKind;
      token?: string;
    };

export interface DomainOutcome {
  kind:
    | 'APPLIED'
    | 'TELEMETRY_ACCEPTED'
    | 'STALE_IGNORED'
    | 'CLAMPED_NOOP'
    | 'REJECTED';
  statusCode?: 400 | 409;
  reason?: string;
}

export interface DomainDecisionResult {
  state: DomainJunctionState;
  effects: DomainEffect[];
  auditRecords: DomainAuditRecord[];
  outcome: DomainOutcome;
}
