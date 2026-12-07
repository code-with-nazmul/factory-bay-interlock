import {
  TIMINGS,
  type ControllerAckInput,
  type ControllerAckStatus,
  type ControllerSimMode,
  type PendingCommand,
  type SignalsState,
} from '@interlock/shared';

export interface PlcReportPayload {
  junctionId: string;
  status: ControllerAckStatus;
  commandId?: string;
  actualSignals?: SignalsState;
  reason?: string;
}

/**
 * Simulates physical PLC signal controllers.
 * Supports AUTO_ACK (~150ms latency) and MANUAL_ACK / delayed fault injection.
 */
export class PlcControllerAdapter {
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly autoAckLatencyMs = TIMINGS.AUTO_ACK_LATENCY_MS) {}

  dispatchCommand(
    junctionId: string,
    command: PendingCommand,
    simMode: ControllerSimMode,
    onReport: (report: PlcReportPayload) => void,
  ): void {
    if (simMode !== 'AUTO_ACK') {
      return;
    }

    const handle = setTimeout(() => {
      this.pendingTimers.delete(handle);
      onReport({
        junctionId,
        status: 'ACK',
        commandId: command.commandId,
        actualSignals: { ...command.targetSignals },
      });
    }, this.autoAckLatencyMs);

    this.pendingTimers.add(handle);
  }

  scheduleDelayedReport(
    input: ControllerAckInput,
    onReport: (report: PlcReportPayload) => void,
  ): void {
    const delayMs = input.delay_ms ?? 0;
    const handle = setTimeout(() => {
      this.pendingTimers.delete(handle);
      onReport({
        junctionId: input.junction_id,
        status: input.status,
        commandId: input.command_id,
        actualSignals: input.actual_signals,
        reason: input.reason,
      });
    }, delayMs);

    this.pendingTimers.add(handle);
  }

  clearAll(): void {
    for (const handle of this.pendingTimers) {
      clearTimeout(handle);
    }
    this.pendingTimers.clear();
  }
}
