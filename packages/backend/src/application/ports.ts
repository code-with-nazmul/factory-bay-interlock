import type {
  AuditHistoryQuery,
  AuditLogEntry,
  ControllerSimMode,
} from '@interlock/shared';
import type {
  RecoveredJunction,
  TransactionAction,
  TransactionContext,
} from '../adapters/postgres/repository.js';
import type { DomainJunctionState } from '../domain/index.js';

export interface JunctionRepository {
  listJunctions(): Promise<DomainJunctionState[]>;
  getJunction(junctionId: string): Promise<DomainJunctionState | null>;
  createJunction(params: {
    id: string;
    name: string;
    description?: string | null;
    nowMs: number;
  }): Promise<{ state: DomainJunctionState; auditEntries: AuditLogEntry[] }>;
  withJunctionTransaction<T>(
    junctionId: string,
    fn: (ctx: TransactionContext) => Promise<TransactionAction<T>>,
  ): Promise<{ result: T; auditEntries: AuditLogEntry[]; state: DomainJunctionState }>;
  updateControllerSimMode(
    junctionId: string,
    simMode: ControllerSimMode,
    nowMs: number,
  ): Promise<DomainJunctionState>;
  getAuditHistory(
    junctionId: string,
    query: AuditHistoryQuery,
  ): Promise<{ items: AuditLogEntry[]; total: number }>;
  recoverAllOnStartup(nowMs?: number): Promise<RecoveredJunction[]>;
}
