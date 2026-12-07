import { useState } from 'react';
import {
  DIRECTIONS,
  VEHICLE_TYPES,
  type Axis,
  type Direction,
  type JunctionSnapshot,
  type VehicleType,
} from '@interlock/shared';
import { Cpu, Hand, Radio, Siren, Zap } from 'lucide-react';

export interface StressTestEntry {
  label: string;
  status: string;
  ok: boolean;
}

interface SimulationPanelProps {
  junction: JunctionSnapshot;
  busyKey: string | null;
  onArrive: (params: {
    direction: Direction;
    vehicleType: VehicleType;
    vehicleId?: string;
    sequenceNo?: number;
  }) => Promise<void>;
  onClearLatest: (direction: Direction) => Promise<void>;
  onCommand: (
    command: 'MANUAL_GREEN_REQUEST' | 'RETURN_TO_AUTOMATIC' | 'RESET_FAIL_SAFE',
    axis?: Axis,
  ) => Promise<void>;
  onControllerReport: (params: {
    status: 'ACK' | 'NACK' | 'OFFLINE' | 'ONLINE';
    delayMs?: number;
    allRedActual?: boolean;
    reason?: string;
  }) => Promise<void>;
  onToggleSimMode: (simMode: 'AUTO_ACK' | 'MANUAL_ACK') => Promise<void>;
  onRunStressTest: () => Promise<StressTestEntry[]>;
}

export function SimulationPanel({
  junction,
  busyKey,
  onArrive,
  onClearLatest,
  onCommand,
  onControllerReport,
  onToggleSimMode,
  onRunStressTest,
}: SimulationPanelProps) {
  const [direction, setDirection] = useState<Direction>('NORTH');
  const [vehicleType, setVehicleType] = useState<VehicleType>('TRUCK');
  const [customVehicleId, setCustomVehicleId] = useState('');
  const [customSeqNo, setCustomSeqNo] = useState('');
  const [stressResults, setStressResults] = useState<StressTestEntry[] | null>(null);

  const inClearance =
    junction.phase === 'NS_YELLOW' ||
    junction.phase === 'EW_YELLOW' ||
    (junction.phase === 'ALL_RED' && junction.phaseDeadlineAtMs !== null);

  const manualDisabled =
    busyKey !== null ||
    junction.mode === 'EMERGENCY' ||
    junction.mode === 'DEGRADED' ||
    inClearance;

  const canResetFailSafe =
    busyKey === null &&
    junction.mode === 'DEGRADED' &&
    junction.controllerStatus !== 'OFFLINE' &&
    junction.pendingCommand === null &&
    junction.actualSignals.north === 'RED' &&
    junction.actualSignals.south === 'RED' &&
    junction.actualSignals.east === 'RED' &&
    junction.actualSignals.west === 'RED';

  async function handleStressClick() {
    const res = await onRunStressTest();
    setStressResults(res);
  }

  return (
    <div className="space-y-4">
      {/* 1. Telemetry & Emergency Trigger */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
        <div className="mb-3 flex items-center gap-2 text-sm font-bold text-slate-100">
          <Radio className="h-4 w-4 text-emerald-400" />
          Telemetry & Emergency Injection
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <label className="text-xs text-slate-400">
            Direction
            <select
              value={direction}
              onChange={(e) => setDirection(e.target.value as Direction)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
            >
              {DIRECTIONS.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs text-slate-400">
            Vehicle Type
            <select
              value={vehicleType}
              onChange={(e) => setVehicleType(e.target.value as VehicleType)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
            >
              {VEHICLE_TYPES.map((vt) => (
                <option key={vt} value={vt}>
                  {vt}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs text-slate-400">
            Vehicle ID (optional)
            <input
              type="text"
              placeholder="auto-generated"
              value={customVehicleId}
              onChange={(e) => setCustomVehicleId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-600"
            />
          </label>

          <label className="text-xs text-slate-400">
            Seq No (optional)
            <input
              type="number"
              min={1}
              placeholder="auto"
              value={customSeqNo}
              onChange={(e) => setCustomSeqNo(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-600"
            />
          </label>
        </div>

        <div className="mt-3 grid grid-cols-3 gap-2">
          <button
            type="button"
            disabled={busyKey !== null}
            onClick={() =>
              void onArrive({
                direction,
                vehicleType,
                vehicleId: customVehicleId.trim() || undefined,
                sequenceNo: customSeqNo ? Number(customSeqNo) : undefined,
              })
            }
            className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
          >
            {busyKey === 'arrive' ? 'Sending...' : 'Vehicle Arrive'}
          </button>

          <button
            type="button"
            disabled={busyKey !== null}
            onClick={() => void onClearLatest(direction)}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-100 transition hover:bg-slate-700 disabled:opacity-50"
          >
            Clear {direction}
          </button>

          <button
            type="button"
            disabled={busyKey !== null}
            onClick={() =>
              void onArrive({
                direction,
                vehicleType: 'EMERGENCY',
              })
            }
            className="inline-flex items-center justify-center gap-1 rounded-lg bg-rose-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-rose-500 disabled:opacity-50"
          >
            <Siren className="h-3.5 w-3.5" />
            Emergency
          </button>
        </div>
      </section>

      {/* 2. Operator Manual Override & Fail-Safe Reset */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-bold text-slate-100">
            <Hand className="h-4 w-4 text-sky-400" />
            Operator Interlock Commands
          </div>
          {inClearance && (
            <span className="text-[11px] font-medium text-amber-300">
              Locked during clearance
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={manualDisabled}
            onClick={() => void onCommand('MANUAL_GREEN_REQUEST', 'NS')}
            title={
              manualDisabled
                ? 'Disabled during clearance, EMERGENCY, or DEGRADED mode'
                : 'Request manual green for North+South'
            }
            className="rounded-lg border border-sky-500/40 bg-sky-950/50 px-3 py-2 text-xs font-semibold text-sky-200 transition hover:bg-sky-900/60 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Manual NS Green
          </button>

          <button
            type="button"
            disabled={manualDisabled}
            onClick={() => void onCommand('MANUAL_GREEN_REQUEST', 'EW')}
            title={
              manualDisabled
                ? 'Disabled during clearance, EMERGENCY, or DEGRADED mode'
                : 'Request manual green for East+West'
            }
            className="rounded-lg border border-sky-500/40 bg-sky-950/50 px-3 py-2 text-xs font-semibold text-sky-200 transition hover:bg-sky-900/60 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Manual EW Green
          </button>

          <button
            type="button"
            disabled={
              busyKey !== null ||
              junction.mode === 'AUTOMATIC' ||
              junction.mode === 'EMERGENCY' ||
              junction.mode === 'DEGRADED'
            }
            onClick={() => void onCommand('RETURN_TO_AUTOMATIC')}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Return to Automatic
          </button>

          <button
            type="button"
            disabled={!canResetFailSafe}
            onClick={() => void onCommand('RESET_FAIL_SAFE')}
            title={
              canResetFailSafe
                ? 'Reset DEGRADED interlock back to AUTOMATIC'
                : 'Requires DEGRADED mode, ONLINE PLC, and confirmed ALL_RED actual signals'
            }
            className="rounded-lg border border-amber-500/50 bg-amber-600/20 px-3 py-2 text-xs font-semibold text-amber-200 transition hover:bg-amber-600/35 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Reset Fail-Safe
          </button>
        </div>
      </section>

      {/* 3. PLC Controller Simulator */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-bold text-slate-100">
            <Cpu className="h-4 w-4 text-violet-400" />
            PLC Controller Simulator
          </div>
          <div className="flex rounded-lg border border-slate-700 bg-slate-950 p-0.5 text-[11px]">
            {(['AUTO_ACK', 'MANUAL_ACK'] as const).map((m) => (
              <button
                key={m}
                type="button"
                disabled={busyKey !== null}
                onClick={() => void onToggleSimMode(m)}
                className={`rounded-md px-2 py-0.5 font-semibold transition ${
                  junction.controllerSimMode === m
                    ? 'bg-violet-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {m === 'AUTO_ACK' ? 'Auto-ACK' : 'Manual PLC'}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={busyKey !== null}
            onClick={() =>
              void onControllerReport({
                status: 'ACK',
                allRedActual: junction.mode === 'DEGRADED',
              })
            }
            className="rounded-lg border border-emerald-500/40 bg-emerald-950/40 px-2.5 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-900/50 disabled:opacity-50"
          >
            Send ACK {junction.mode === 'DEGRADED' ? '(ALL_RED)' : ''}
          </button>

          <button
            type="button"
            disabled={busyKey !== null}
            onClick={() =>
              void onControllerReport({
                status: 'NACK',
                reason: 'Operator simulated PLC NACK',
              })
            }
            className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-2.5 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-900/50 disabled:opacity-50"
          >
            Simulate NACK
          </button>

          <button
            type="button"
            disabled={busyKey !== null}
            onClick={() =>
              void onControllerReport({
                status: 'ACK',
                delayMs: 4000,
              })
            }
            className="rounded-lg border border-amber-500/40 bg-amber-950/40 px-2.5 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-900/50 disabled:opacity-50"
          >
            Delayed ACK (4.0s)
          </button>

          <button
            type="button"
            disabled={busyKey !== null}
            onClick={() =>
              void onControllerReport({
                status: junction.controllerStatus === 'OFFLINE' ? 'ONLINE' : 'OFFLINE',
                allRedActual: junction.controllerStatus === 'OFFLINE',
                reason:
                  junction.controllerStatus === 'OFFLINE'
                    ? 'PLC reconnected ONLINE'
                    : 'Operator simulated PLC OFFLINE',
              })
            }
            className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            {junction.controllerStatus === 'OFFLINE' ? 'Bring PLC ONLINE' : 'Simulate OFFLINE'}
          </button>
        </div>
      </section>

      {/* 4. 1-Click Concurrent Stress Test */}
      <section className="rounded-xl border border-indigo-500/40 bg-indigo-950/20 p-4">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-bold text-indigo-200">
            <Zap className="h-4 w-4 text-indigo-400" />
            Concurrency Verification
          </div>
        </div>
        <p className="mb-3 text-xs text-slate-400">
          Fires 5 simultaneous requests (Truck NORTH, duplicate event retry, Forklift EAST,
          Manual EW Override, Emergency SOUTH) via <code>Promise.all</code>.
        </p>

        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() => void handleStressClick()}
          className="w-full rounded-lg bg-indigo-600 px-3 py-2 text-xs font-bold text-white transition hover:bg-indigo-500 disabled:opacity-50"
        >
          {busyKey === 'stress'
            ? 'Running 5-Event Concurrent Burst...'
            : 'Run 1-Click Concurrent Stress Test (5 Events)'}
        </button>

        {stressResults && (
          <div className="mt-3 space-y-1.5 rounded-lg border border-slate-800 bg-slate-950 p-2.5 text-[11px]">
            {stressResults.map((r, i) => (
              <div key={i} className="flex items-center justify-between gap-2">
                <span className="truncate text-slate-300">{r.label}</span>
                <span
                  className={`shrink-0 font-mono font-semibold ${
                    r.ok ? 'text-emerald-300' : 'text-amber-300'
                  }`}
                >
                  {r.status}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
