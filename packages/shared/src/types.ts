export type Direction = 'NORTH' | 'SOUTH' | 'EAST' | 'WEST';
export type Axis = 'NS' | 'EW';
export type SignalColor = 'RED' | 'YELLOW' | 'GREEN';

export type Phase =
  | 'ALL_RED'
  | 'NS_GREEN'
  | 'NS_YELLOW'
  | 'EW_GREEN'
  | 'EW_YELLOW';

export type JunctionMode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED';

export type VehicleType =
  | 'EMERGENCY'
  | 'TRUCK'
  | 'FORKLIFT'
  | 'EMPLOYEE_VEHICLE';

export type TelemetryEventType = 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';

export type OperatorCommandType =
  | 'MANUAL_GREEN_REQUEST'
  | 'RETURN_TO_AUTOMATIC'
  | 'RESET_FAIL_SAFE';

export type ControllerAckStatus = 'ACK' | 'NACK' | 'OFFLINE' | 'ONLINE';

export type ControllerStatus =
  | 'ONLINE'
  | 'OFFLINE'
  | 'PENDING_ACK'
  | 'NACKED'
  | 'TIMED_OUT';

export type ControllerSimMode = 'AUTO_ACK' | 'MANUAL_ACK';

export type AuditEventType =
  | 'JUNCTION_CREATED'
  | 'TELEMETRY_ACCEPTED'
  | 'TELEMETRY_DEDUPLICATED'
  | 'TELEMETRY_STALE_IGNORED'
  | 'TELEMETRY_ANOMALY'
  | 'PHASE_TRANSITION'
  | 'MODE_CHANGED'
  | 'SCHEDULER_DECISION'
  | 'OPERATOR_COMMAND'
  | 'COMMAND_REJECTED'
  | 'EMERGENCY_PREEMPTION'
  | 'EMERGENCY_CLEARED'
  | 'CONTROLLER_COMMAND_SENT'
  | 'CONTROLLER_ACK'
  | 'CONTROLLER_NACK'
  | 'CONTROLLER_TIMEOUT'
  | 'CONTROLLER_OFFLINE'
  | 'CONTROLLER_ONLINE'
  | 'FAIL_SAFE_ENTERED'
  | 'FAIL_SAFE_RESET'
  | 'CRASH_RECOVERY_INTERLOCK';

export interface SignalsState {
  north: SignalColor;
  south: SignalColor;
  east: SignalColor;
  west: SignalColor;
}

export interface QueuedVehicle {
  vehicleId: string;
  vehicleType: VehicleType;
  direction: Direction;
  arrivedAtMs: number;
  lastSequenceNo: number;
}

export type DirectionQueues = Record<Direction, QueuedVehicle[]>;

export interface AxisScoreBreakdown {
  axis: Axis;
  queueSize: number;
  queuePoints: number;
  priorityPoints: number;
  oldestWaitSec: number;
  waitPoints: number;
  starvationBonus: number;
  totalScore: number;
}

export interface PendingCommand {
  commandId: string;
  targetPhase: Phase;
  targetSignals: SignalsState;
  sentAtMs: number;
  deadlineAtMs: number;
}

export interface JunctionSnapshot {
  id: string;
  name: string;
  description: string | null;
  mode: JunctionMode;
  phase: Phase;
  pendingTargetAxis: Axis | null;
  desiredSignals: SignalsState;
  actualSignals: SignalsState;
  signalsDiverged: boolean;
  controllerStatus: ControllerStatus;
  controllerSimMode: ControllerSimMode;
  pendingCommand: PendingCommand | null;
  phaseStartedAtMs: number;
  phaseDeadlineAtMs: number | null;
  manualAxis: Axis | null;
  manualExpiresAtMs: number | null;
  emergencyAxis: Axis | null;
  emergencyStartedAtMs: number | null;
  queues: DirectionQueues;
  queueCounts: Record<Direction, number>;
  scores: Record<Axis, AxisScoreBreakdown>;
  degradedReason: string | null;
  version: number;
  updatedAtMs: number;
}

export interface AuditLogEntry {
  id: number;
  junctionId: string;
  eventType: AuditEventType;
  direction: Direction | null;
  mode: JunctionMode;
  message: string;
  metadata: Record<string, unknown>;
  createdAtMs: number;
}

export interface TelemetryResponse {
  status: 'ACCEPTED' | 'DUPLICATE_IGNORED' | 'STALE_IGNORED' | 'CLAMPED_NOOP';
  eventId: string;
  junction: JunctionSnapshot;
}

export interface CommandResponse {
  status: 'APPLIED';
  junction: JunctionSnapshot;
}

export interface ControllerAckResponse {
  status: 'RECORDED' | 'SCHEDULED_DELAYED';
  junction: JunctionSnapshot;
}

export type StreamEvent =
  | {
      type: 'SNAPSHOT';
      junctions: JunctionSnapshot[];
      timestampMs: number;
    }
  | {
      type: 'JUNCTION_UPDATED';
      junction: JunctionSnapshot;
      latestAudit?: AuditLogEntry;
      timestampMs: number;
    };
