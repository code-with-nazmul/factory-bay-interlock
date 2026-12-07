import type {
  AuditHistoryQuery,
  AuditLogEntry,
  CommandResponse,
  ControllerAckInput,
  ControllerAckResponse,
  ControllerSimMode,
  ControllerSimModeInput,
  CreateJunctionInput,
  JunctionSnapshot,
  OperatorCommandInput,
  PendingCommand,
  TelemetryEventInput,
  TelemetryResponse,
} from '@interlock/shared';
import {
  JunctionNotFoundError,
  OptimisticLockError,
  type TransactionAction,
  type TransactionContext,
} from '../adapters/postgres/repository.js';
import {
  PlcControllerAdapter,
  type PlcReportPayload,
} from '../adapters/controller/plcSimulator.js';
import {
  applyDomainInput,
  toJunctionSnapshot,
  type DomainEffect,
  type DomainInput,
  type DomainJunctionState,
  type TimerKind,
} from '../domain/index.js';
import { PerJunctionActorQueue } from './actorQueue.js';
import type { JunctionRepository } from './ports.js';
import { NonBlockingTimerManager } from './timerManager.js';

export class CommandRejectedError extends Error {
  constructor(
    public readonly statusCode: 400 | 409,
    message: string,
  ) {
    super(message);
    this.name = 'CommandRejectedError';
  }
}

export type JunctionUpdateListener = (
  junction: JunctionSnapshot,
  latestAudit?: AuditLogEntry,
) => void;

export interface JunctionServiceOptions {
  repository: JunctionRepository;
  plcAdapter?: PlcControllerAdapter;
  timerManager?: NonBlockingTimerManager;
  actorQueue?: PerJunctionActorQueue;
  now?: () => number;
  onJunctionUpdated?: JunctionUpdateListener;
}

export class JunctionService {
  private readonly repo: JunctionRepository;
  private readonly plcAdapter: PlcControllerAdapter;
  private readonly timerManager: NonBlockingTimerManager;
  private readonly actorQueue: PerJunctionActorQueue;
  private readonly now: () => number;
  private readonly listeners = new Set<JunctionUpdateListener>();
  private isShutDown = false;

  constructor(options: JunctionServiceOptions) {
    this.repo = options.repository;
    this.plcAdapter = options.plcAdapter ?? new PlcControllerAdapter();
    this.timerManager = options.timerManager ?? new NonBlockingTimerManager();
    this.actorQueue = options.actorQueue ?? new PerJunctionActorQueue();
    this.now = options.now ?? (() => Date.now());
    if (options.onJunctionUpdated) {
      this.listeners.add(options.onJunctionUpdated);
    }
  }

  subscribeUpdates(listener: JunctionUpdateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitUpdate(
    junction: JunctionSnapshot,
    auditEntries: AuditLogEntry[],
  ): void {
    const latest = auditEntries[auditEntries.length - 1];
    for (const listener of this.listeners) {
      listener(junction, latest);
    }
  }

  async initialize(): Promise<JunctionSnapshot[]> {
    this.isShutDown = false;
    const nowMs = this.now();
    const recovered = await this.repo.recoverAllOnStartup(nowMs);
    const snapshots: JunctionSnapshot[] = [];

    for (const item of recovered) {
      this.applyEffects(item.state.id, item.effects, item.state.controllerSimMode, nowMs);
      const snap = toJunctionSnapshot(item.state, nowMs);
      snapshots.push(snap);
      this.emitUpdate(snap, item.auditEntries);
    }

    return snapshots;
  }

  shutdown(): void {
    this.isShutDown = true;
    this.timerManager.clearAll();
    this.plcAdapter.clearAll();
  }

  async listJunctions(): Promise<JunctionSnapshot[]> {
    const nowMs = this.now();
    const rows = await this.repo.listJunctions();
    return rows.map((state) => toJunctionSnapshot(state, nowMs));
  }

  async getJunction(junctionId: string): Promise<JunctionSnapshot> {
    const nowMs = this.now();
    const state = await this.repo.getJunction(junctionId);
    if (!state) {
      throw new JunctionNotFoundError(junctionId);
    }
    return toJunctionSnapshot(state, nowMs);
  }

  async createJunction(input: CreateJunctionInput): Promise<JunctionSnapshot> {
    const nowMs = this.now();
    const { state, auditEntries } = await this.repo.createJunction({
      id: input.id,
      name: input.name,
      description: input.description ?? null,
      nowMs,
    });
    const snapshot = toJunctionSnapshot(state, nowMs);
    this.emitUpdate(snapshot, auditEntries);
    return snapshot;
  }

  async ingestTelemetry(input: TelemetryEventInput): Promise<TelemetryResponse> {
    return this.actorQueue.enqueue(input.junction_id, async () => {
      const nowMs = this.now();
      const txOut = await this.runWithOptimisticRetry<{
        status: TelemetryResponse['status'];
        effects: DomainEffect[];
        simMode: ControllerSimMode;
      }>(input.junction_id, async (ctx) => {
        const claimed = await ctx.claimEventId(input.event_id, nowMs);
        if (!claimed) {
          return {
            commit: false,
            result: {
              status: 'DUPLICATE_IGNORED' as const,
              effects: [] as DomainEffect[],
              simMode: ctx.state.controllerSimMode,
            },
          };
        }

        const decision = applyDomainInput(
          ctx.state,
          {
            type: 'TELEMETRY',
            eventId: input.event_id,
            direction: input.direction,
            vehicleId: input.vehicle_id,
            vehicleType: input.vehicle_type,
            eventType: input.event_type,
            sequenceNo: input.sequence_no,
            clientTimestamp: input.timestamp,
          },
          nowMs,
        );

        const mappedStatus: TelemetryResponse['status'] =
          decision.outcome.kind === 'STALE_IGNORED'
            ? 'STALE_IGNORED'
            : decision.outcome.kind === 'CLAMPED_NOOP'
              ? 'CLAMPED_NOOP'
              : 'ACCEPTED';

        return {
          commit: true,
          nextState: decision.state,
          auditRecords: decision.auditRecords,
          result: {
            status: mappedStatus,
            effects: decision.effects,
            simMode: decision.state.controllerSimMode,
          },
        };
      });

      this.applyEffects(
        input.junction_id,
        txOut.result.effects,
        txOut.result.simMode,
        nowMs,
      );

      const snapshot = toJunctionSnapshot(txOut.state, nowMs);
      if (txOut.result.status !== 'DUPLICATE_IGNORED') {
        this.emitUpdate(snapshot, txOut.auditEntries);
      }

      return {
        status: txOut.result.status,
        eventId: input.event_id,
        junction: snapshot,
      };
    });
  }

  async executeOperatorCommand(
    junctionId: string,
    input: OperatorCommandInput,
  ): Promise<CommandResponse> {
    return this.actorQueue.enqueue(junctionId, async () => {
      const nowMs = this.now();
      const txOut = await this.runWithOptimisticRetry(junctionId, async (ctx) => {
        const decision = applyDomainInput(
          ctx.state,
          {
            type: 'OPERATOR_COMMAND',
            command: input.command,
            axis: input.axis,
            direction: input.direction,
            operatorId: input.operator_id,
            reason: input.reason,
          },
          nowMs,
        );

        return {
          commit: true,
          nextState: decision.state,
          auditRecords: decision.auditRecords,
          result: decision,
        };
      });

      const snapshot = toJunctionSnapshot(txOut.state, nowMs);
      this.emitUpdate(snapshot, txOut.auditEntries);

      if (txOut.result.outcome.kind === 'REJECTED') {
        throw new CommandRejectedError(
          txOut.result.outcome.statusCode ?? 409,
          txOut.result.outcome.reason ?? 'Command rejected',
        );
      }

      this.applyEffects(
        junctionId,
        txOut.result.effects,
        txOut.state.controllerSimMode,
        nowMs,
      );

      return {
        status: 'APPLIED',
        junction: snapshot,
      };
    });
  }

  async handleControllerAck(
    input: ControllerAckInput,
  ): Promise<ControllerAckResponse> {
    if (input.delay_ms && input.delay_ms > 0) {
      const existing = await this.getJunction(input.junction_id);
      this.plcAdapter.scheduleDelayedReport(input, (report) => {
        void this.enqueuePlcReport(report);
      });
      return {
        status: 'SCHEDULED_DELAYED',
        junction: existing,
      };
    }

    const snapshot = await this.enqueuePlcReport({
      junctionId: input.junction_id,
      status: input.status,
      commandId: input.command_id,
      actualSignals: input.actual_signals,
      reason: input.reason,
    });

    return {
      status: 'RECORDED',
      junction: snapshot,
    };
  }

  async setControllerSimMode(
    input: ControllerSimModeInput,
  ): Promise<JunctionSnapshot> {
    return this.actorQueue.enqueue(input.junction_id, async () => {
      const nowMs = this.now();
      const state = await this.repo.updateControllerSimMode(
        input.junction_id,
        input.sim_mode,
        nowMs,
      );
      const snapshot = toJunctionSnapshot(state, nowMs);
      this.emitUpdate(snapshot, []);
      return snapshot;
    });
  }

  async getAuditHistory(
    junctionId: string,
    query: AuditHistoryQuery,
  ): Promise<{ items: AuditLogEntry[]; total: number }> {
    return this.repo.getAuditHistory(junctionId, query);
  }

  private async enqueuePlcReport(
    report: PlcReportPayload,
  ): Promise<JunctionSnapshot> {
    return this.actorQueue.enqueue(report.junctionId, async () => {
      const nowMs = this.now();
      const txOut = await this.applyInputTransaction(
        report.junctionId,
        {
          type: 'CONTROLLER_REPORT',
          status: report.status,
          commandId: report.commandId,
          actualSignals: report.actualSignals,
          reason: report.reason,
        },
        nowMs,
      );
      return txOut;
    });
  }

  private async enqueueTimerExpiration(
    junctionId: string,
    kind: TimerKind,
    token?: string,
  ): Promise<void> {
    if (this.isShutDown) return;
    try {
      await this.actorQueue.enqueue(junctionId, async () => {
        if (this.isShutDown) return;
        const nowMs = this.now();
        await this.applyInputTransaction(
          junctionId,
          {
            type: 'TIMER_EXPIRED',
            kind,
            token,
          },
          nowMs,
        );
      });
    } catch (err) {
      console.error(
        `[JunctionService] Timer ${kind} failed for ${junctionId}:`,
        err,
      );
    }
  }

  private async applyInputTransaction(
    junctionId: string,
    input: DomainInput,
    nowMs: number,
  ): Promise<JunctionSnapshot> {
    const txOut = await this.runWithOptimisticRetry(junctionId, async (ctx) => {
      const decision = applyDomainInput(ctx.state, input, nowMs);
      return {
        commit: true,
        nextState: decision.state,
        auditRecords: decision.auditRecords,
        result: decision.effects,
      };
    });

    this.applyEffects(
      junctionId,
      txOut.result,
      txOut.state.controllerSimMode,
      nowMs,
    );

    const snapshot = toJunctionSnapshot(txOut.state, nowMs);
    this.emitUpdate(snapshot, txOut.auditEntries);
    return snapshot;
  }

  private applyEffects(
    junctionId: string,
    effects: DomainEffect[],
    simMode: JunctionSnapshot['controllerSimMode'],
    nowMs: number,
  ): void {
    if (this.isShutDown || effects.length === 0) return;

    this.timerManager.applyEffects(junctionId, effects, nowMs, {
      onTimerFire: (jId, kind, token) => {
        void this.enqueueTimerExpiration(jId, kind, token);
      },
      onSendCommand: (jId, command: PendingCommand) => {
        this.plcAdapter.dispatchCommand(jId, command, simMode, (report) => {
          if (this.isShutDown) return;
          void this.enqueuePlcReport(report).catch((err) => {
            console.error(
              `[JunctionService] Auto-ACK dispatch failed for ${jId}:`,
              err,
            );
          });
        });
      },
    });
  }

  private async runWithOptimisticRetry<T>(
    junctionId: string,
    fn: (ctx: TransactionContext) => Promise<TransactionAction<T>>,
  ): Promise<{ result: T; auditEntries: AuditLogEntry[]; state: DomainJunctionState }> {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.repo.withJunctionTransaction<T>(junctionId, fn);
      } catch (err) {
        if (err instanceof OptimisticLockError && attempt < maxAttempts) {
          continue;
        }
        throw err;
      }
    }
    throw new Error('Unreachable optimistic retry exit');
  }
}
