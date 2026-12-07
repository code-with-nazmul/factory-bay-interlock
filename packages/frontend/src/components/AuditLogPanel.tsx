import { useState } from 'react';
import {
  DIRECTIONS,
  type AuditEventType,
  type AuditLogEntry,
  type Direction,
  type JunctionMode,
} from '@interlock/shared';
import { History, RefreshCw } from 'lucide-react';

const AUDIT_TYPES: AuditEventType[] = [
  'TELEMETRY_ACCEPTED',
  'TELEMETRY_STALE_IGNORED',
  'TELEMETRY_ANOMALY',
  'PHASE_TRANSITION',
  'MODE_CHANGED',
  'SCHEDULER_DECISION',
  'OPERATOR_COMMAND',
  'COMMAND_REJECTED',
  'EMERGENCY_PREEMPTION',
  'EMERGENCY_CLEARED',
  'CONTROLLER_COMMAND_SENT',
  'CONTROLLER_ACK',
  'CONTROLLER_NACK',
  'CONTROLLER_TIMEOUT',
  'CONTROLLER_OFFLINE',
  'CONTROLLER_ONLINE',
  'FAIL_SAFE_ENTERED',
  'FAIL_SAFE_RESET',
  'CRASH_RECOVERY_INTERLOCK',
  'JUNCTION_CREATED',
];

const MODES: JunctionMode[] = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'];

interface AuditLogPanelProps {
  items: AuditLogEntry[];
  total: number;
  loading: boolean;
  filters: {
    eventType: string;
    direction: Direction | '';
    mode: JunctionMode | '';
  };
  onFiltersChange: (next: {
    eventType: string;
    direction: Direction | '';
    mode: JunctionMode | '';
  }) => void;
  onRefresh: () => void;
}

export function AuditLogPanel({
  items,
  total,
  loading,
  filters,
  onFiltersChange,
  onRefresh,
}: AuditLogPanelProps) {
  const [expandedId, setExpandedId] = useState<number | null>(null);

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm font-bold text-slate-100">
          <History className="h-4 w-4 text-slate-400" />
          Immutable Audit & Event History
          <span className="rounded bg-slate-800 px-2 py-0.5 text-xs font-normal text-slate-400">
            {total} total
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            aria-label="Filter by event type"
            value={filters.eventType}
            onChange={(e) =>
              onFiltersChange({ ...filters, eventType: e.target.value })
            }
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-200"
          >
            <option value="">All Event Types</option>
            {AUDIT_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by direction"
            value={filters.direction}
            onChange={(e) =>
              onFiltersChange({
                ...filters,
                direction: e.target.value as Direction | '',
              })
            }
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-200"
          >
            <option value="">All Directions</option>
            {DIRECTIONS.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by mode"
            value={filters.mode}
            onChange={(e) =>
              onFiltersChange({
                ...filters,
                mode: e.target.value as JunctionMode | '',
              })
            }
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-200"
          >
            <option value="">All Modes</option>
            {MODES.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      <div className="max-h-80 overflow-auto rounded-lg border border-slate-800 bg-slate-950">
        <table className="w-full text-left text-xs">
          <thead className="sticky top-0 border-b border-slate-800 bg-slate-900 text-[11px] uppercase text-slate-400">
            <tr>
              <th className="px-3 py-2">Time</th>
              <th className="px-3 py-2">Event Type</th>
              <th className="px-3 py-2">Mode</th>
              <th className="px-3 py-2">Dir</th>
              <th className="px-3 py-2">Message</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {items.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-3 py-6 text-center text-slate-500">
                  No audit events match the active filters.
                </td>
              </tr>
            ) : (
              items.map((entry) => (
                <tr
                  key={entry.id}
                  onClick={() =>
                    setExpandedId(expandedId === entry.id ? null : entry.id)
                  }
                  className="cursor-pointer transition hover:bg-slate-900/80"
                >
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-slate-400">
                    {new Date(entry.createdAtMs).toLocaleTimeString()}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] font-semibold text-sky-300">
                    {entry.eventType}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-[11px] text-slate-300">
                    {entry.mode}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-[11px] text-slate-400">
                    {entry.direction ?? '—'}
                  </td>
                  <td className="px-3 py-2 text-slate-200">
                    <div>{entry.message}</div>
                    {expandedId === entry.id &&
                      Object.keys(entry.metadata).length > 0 && (
                        <pre className="mt-1.5 overflow-x-auto rounded bg-slate-900 p-2 font-mono text-[10px] text-slate-300">
                          {JSON.stringify(entry.metadata, null, 2)}
                        </pre>
                      )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
