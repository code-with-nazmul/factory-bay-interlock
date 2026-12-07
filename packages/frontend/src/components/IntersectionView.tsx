import type {
  Direction,
  JunctionMode,
  JunctionSnapshot,
  QueuedVehicle,
  SignalColor,
  VehicleType,
} from '@interlock/shared';
import { AlertTriangle, Clock, ShieldAlert, Siren, X } from 'lucide-react';

interface IntersectionViewProps {
  junction: JunctionSnapshot;
  nowMs: number;
  onClearVehicle: (vehicle: QueuedVehicle) => void;
  busyKey: string | null;
}

const SIGNAL_STYLES: Record<SignalColor, { dot: string; text: string; ring: string }> = {
  GREEN: {
    dot: 'bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.85)]',
    text: 'text-emerald-300',
    ring: 'border-emerald-500/40 bg-emerald-950/30',
  },
  YELLOW: {
    dot: 'bg-amber-400 shadow-[0_0_12px_rgba(251,191,36,0.85)]',
    text: 'text-amber-300',
    ring: 'border-amber-500/40 bg-amber-950/30',
  },
  RED: {
    dot: 'bg-rose-500 shadow-[0_0_10px_rgba(244,63,94,0.7)]',
    text: 'text-rose-300',
    ring: 'border-rose-500/30 bg-rose-950/20',
  },
};

const MODE_BADGE: Record<JunctionMode, string> = {
  AUTOMATIC: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
  MANUAL: 'bg-sky-500/15 text-sky-300 border-sky-500/40',
  EMERGENCY: 'bg-rose-500/20 text-rose-200 border-rose-500/60 animate-pulse',
  DEGRADED: 'bg-amber-500/20 text-amber-200 border-amber-500/60',
};

const VEHICLE_BADGE: Record<VehicleType, string> = {
  EMERGENCY: 'bg-rose-500/20 text-rose-200 border-rose-500/50',
  TRUCK: 'bg-amber-500/15 text-amber-200 border-amber-500/40',
  FORKLIFT: 'bg-sky-500/15 text-sky-200 border-sky-500/40',
  EMPLOYEE_VEHICLE: 'bg-slate-700/60 text-slate-200 border-slate-600',
};

function formatCountdown(deadlineMs: number | null, nowMs: number): string | null {
  if (deadlineMs === null) return null;
  const remaining = Math.max(0, (deadlineMs - nowMs) / 1000);
  return `${remaining.toFixed(1)}s`;
}

function signalKey(dir: Direction): 'north' | 'south' | 'east' | 'west' {
  switch (dir) {
    case 'NORTH':
      return 'north';
    case 'SOUTH':
      return 'south';
    case 'EAST':
      return 'east';
    case 'WEST':
      return 'west';
  }
}

function CorridorCard({
  direction,
  junction,
  onClearVehicle,
  busyKey,
}: {
  direction: Direction;
  junction: JunctionSnapshot;
  onClearVehicle: (v: QueuedVehicle) => void;
  busyKey: string | null;
}) {
  const key = signalKey(direction);
  const desired = junction.desiredSignals[key];
  const actual = junction.actualSignals[key];
  const diverged = desired !== actual;
  const queue = junction.queues[direction];

  return (
    <div
      className={`rounded-xl border p-3 transition-colors ${
        diverged
          ? 'border-amber-400 bg-amber-950/30'
          : 'border-slate-800 bg-slate-900/90'
      }`}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs font-bold tracking-wider text-slate-300">
          {direction}
        </span>
        <span className="rounded bg-slate-800 px-2 py-0.5 text-xs font-medium text-slate-300">
          Queue: {queue.length}
        </span>
      </div>

      <div className="mb-2.5 grid grid-cols-2 gap-2 text-xs">
        <div
          className={`flex items-center justify-between rounded-lg border px-2 py-1.5 ${SIGNAL_STYLES[desired].ring}`}
        >
          <span className="text-[10px] uppercase text-slate-400">Desired</span>
          <span className={`flex items-center gap-1.5 font-semibold ${SIGNAL_STYLES[desired].text}`}>
            <span className={`h-2.5 w-2.5 rounded-full ${SIGNAL_STYLES[desired].dot}`} />
            {desired}
          </span>
        </div>
        <div
          className={`flex items-center justify-between rounded-lg border px-2 py-1.5 ${SIGNAL_STYLES[actual].ring}`}
        >
          <span className="text-[10px] uppercase text-slate-400">Actual</span>
          <span className={`flex items-center gap-1.5 font-semibold ${SIGNAL_STYLES[actual].text}`}>
            <span className={`h-2.5 w-2.5 rounded-full ${SIGNAL_STYLES[actual].dot}`} />
            {actual}
          </span>
        </div>
      </div>

      <div className="flex min-h-[34px] flex-wrap gap-1.5">
        {queue.length === 0 ? (
          <span className="text-xs italic text-slate-500">No vehicles waiting</span>
        ) : (
          queue.map((v) => (
            <button
              key={v.vehicleId}
              type="button"
              disabled={busyKey !== null}
              onClick={() => onClearVehicle(v)}
              title={`Click to send VEHICLE_CLEARED for ${v.vehicleId}`}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition hover:brightness-125 disabled:opacity-50 ${VEHICLE_BADGE[v.vehicleType]}`}
            >
              <span>{v.vehicleId}</span>
              <span className="opacity-70">({v.vehicleType === 'EMPLOYEE_VEHICLE' ? 'EMP' : v.vehicleType.slice(0, 3)})</span>
              <X className="h-3 w-3 opacity-80" />
            </button>
          ))
        )}
      </div>
    </div>
  );
}

export function IntersectionView({
  junction,
  nowMs,
  onClearVehicle,
  busyKey,
}: IntersectionViewProps) {
  const phaseCountdown = formatCountdown(junction.phaseDeadlineAtMs, nowMs);
  const manualCountdown = formatCountdown(junction.manualExpiresAtMs, nowMs);
  const greenElapsedSec =
    junction.phase === 'NS_GREEN' || junction.phase === 'EW_GREEN'
      ? Math.max(0, (nowMs - junction.phaseStartedAtMs) / 1000).toFixed(1)
      : null;

  return (
    <div className="space-y-4">
      {/* Status & Mode Alerts */}
      {junction.mode === 'DEGRADED' && (
        <div className="flex items-start gap-3 rounded-xl border border-amber-500/60 bg-amber-950/40 p-3 text-sm text-amber-200">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
          <div>
            <div className="font-semibold">FAIL-SAFE / DEGRADED INTERLOCK ACTIVE</div>
            <div className="text-xs text-amber-200/80">
              {junction.degradedReason ?? 'Hardware/controller divergence detected.'} Desired
              signals are locked to ALL_RED. Verify PLC is ONLINE with ALL_RED actual signals,
              then click <strong>Reset Fail-Safe</strong>.
            </div>
          </div>
        </div>
      )}

      {junction.mode === 'EMERGENCY' && (
        <div className="flex items-center gap-3 rounded-xl border border-rose-500/60 bg-rose-950/40 p-3 text-sm text-rose-200">
          <Siren className="h-5 w-5 shrink-0 animate-pulse text-rose-400" />
          <div>
            <span className="font-semibold">EMERGENCY PREEMPTION: </span>
            Serving <strong>{junction.emergencyAxis}</strong> corridor until all emergency
            vehicles clear.
          </div>
        </div>
      )}

      {junction.signalsDiverged && (
        <div className="flex items-center gap-2 rounded-xl border border-amber-500/50 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
          <span>
            <strong>Desired vs. Actual Divergence:</strong> Controller has not confirmed the
            latest desired signal state yet.
          </span>
        </div>
      )}

      {/* Top Metadata Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/80 p-3.5">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="text-lg font-bold text-white">{junction.name}</h2>
            <span
              className={`rounded-full border px-2.5 py-0.5 text-xs font-bold ${MODE_BADGE[junction.mode]}`}
            >
              {junction.mode}
            </span>
          </div>
          {junction.description && (
            <p className="mt-0.5 text-xs text-slate-400">{junction.description}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5">
            <span className="text-slate-400">PLC: </span>
            <span
              className={`font-semibold ${
                junction.controllerStatus === 'ONLINE'
                  ? 'text-emerald-300'
                  : junction.controllerStatus === 'PENDING_ACK'
                    ? 'text-sky-300'
                    : 'text-rose-300'
              }`}
            >
              {junction.controllerStatus}
            </span>
          </div>
          <div className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5">
            <span className="text-slate-400">Version: </span>
            <span className="font-mono text-slate-200">v{junction.version}</span>
          </div>
        </div>
      </div>

      {/* 4-Way Visual Intersection Grid */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <div className="md:col-start-2">
          <CorridorCard
            direction="NORTH"
            junction={junction}
            onClearVehicle={onClearVehicle}
            busyKey={busyKey}
          />
        </div>

        <div className="md:col-start-1 md:row-start-2">
          <CorridorCard
            direction="WEST"
            junction={junction}
            onClearVehicle={onClearVehicle}
            busyKey={busyKey}
          />
        </div>

        {/* Center Interlock Box */}
        <div className="flex flex-col items-center justify-center rounded-xl border border-slate-700 bg-slate-950 p-4 text-center md:col-start-2 md:row-start-2">
          <div className="text-[11px] font-semibold uppercase tracking-widest text-slate-400">
            Interlock Core
          </div>
          <div className="mt-1 font-mono text-lg font-bold text-white">
            {junction.phase}
          </div>

          {junction.pendingTargetAxis && (
            <div className="mt-1 text-xs text-amber-300">
              Clearing → <strong>{junction.pendingTargetAxis}</strong>
            </div>
          )}

          {phaseCountdown && (
            <div className="mt-2 inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-300">
              <Clock className="h-3.5 w-3.5" />
              Clearance: {phaseCountdown}
            </div>
          )}

          {greenElapsedSec && (
            <div className="mt-2 text-xs text-emerald-300/90">
              Green Elapsed: {greenElapsedSec}s / 12.0s
            </div>
          )}

          {manualCountdown && junction.mode === 'MANUAL' && (
            <div className="mt-1.5 text-xs text-sky-300">
              Manual TTL ({junction.manualAxis}): {manualCountdown}
            </div>
          )}
        </div>

        <div className="md:col-start-3 md:row-start-2">
          <CorridorCard
            direction="EAST"
            junction={junction}
            onClearVehicle={onClearVehicle}
            busyKey={busyKey}
          />
        </div>

        <div className="md:col-start-2 md:row-start-3">
          <CorridorCard
            direction="SOUTH"
            junction={junction}
            onClearVehicle={onClearVehicle}
            busyKey={busyKey}
          />
        </div>
      </div>

      {/* Live Deterministic Scoring Comparison */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {(['NS', 'EW'] as const).map((axis) => {
          const s = junction.scores[axis];
          return (
            <div
              key={axis}
              className="rounded-xl border border-slate-800 bg-slate-900/70 p-3 text-xs"
            >
              <div className="mb-1.5 flex items-center justify-between">
                <span className="font-bold text-slate-200">{axis} Axis Score</span>
                <span className="font-mono text-sm font-bold text-emerald-300">
                  {s.totalScore} pts
                </span>
              </div>
              <div className="grid grid-cols-4 gap-1 text-[11px] text-slate-400">
                <div>Queue: {s.queuePoints}</div>
                <div>Priority: {s.priorityPoints}</div>
                <div>Wait: {s.waitPoints}</div>
                <div className={s.starvationBonus > 0 ? 'font-bold text-amber-300' : ''}>
                  Starve: {s.starvationBonus}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
