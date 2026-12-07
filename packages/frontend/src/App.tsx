import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_JUNCTION_ID,
  type AuditLogEntry,
  type Axis,
  type Direction,
  type JunctionMode,
  type JunctionSnapshot,
  type QueuedVehicle,
  type StreamEvent,
  type VehicleType,
} from '@interlock/shared';
import { AlertCircle, Factory, Plus, Wifi, WifiOff, X } from 'lucide-react';
import { ApiError, apiClient } from './api/client';
import { AuditLogPanel } from './components/AuditLogPanel';
import { IntersectionView } from './components/IntersectionView';
import { NewJunctionModal } from './components/NewJunctionModal';
import { SimulationPanel, type StressTestEntry } from './components/SimulationPanel';

type SseStatus = 'CONNECTING' | 'CONNECTED' | 'OFFLINE';

export function App() {
  const [junctionsMap, setJunctionsMap] = useState<Record<string, JunctionSnapshot>>({});
  const [selectedId, setSelectedId] = useState<string>(DEFAULT_JUNCTION_ID);
  const [sseStatus, setSseStatus] = useState<SseStatus>('CONNECTING');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [modalOpen, setModalOpen] = useState(false);

  const [auditItems, setAuditItems] = useState<AuditLogEntry[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditFilters, setAuditFilters] = useState<{
    eventType: string;
    direction: Direction | '';
    mode: JunctionMode | '';
  }>({
    eventType: '',
    direction: '',
    mode: '',
  });

  const vehicleSeqRef = useRef(1);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;

  const junctionsList = useMemo(
    () => Object.values(junctionsMap).sort((a, b) => a.id.localeCompare(b.id)),
    [junctionsMap],
  );
  const selectedJunction = junctionsMap[selectedId] ?? junctionsList[0] ?? null;

  const fetchAudit = useCallback(
    async (junctionId: string) => {
      setAuditLoading(true);
      try {
        const res = await apiClient.getAuditHistory(junctionId, {
          event_type: auditFilters.eventType || undefined,
          direction: auditFilters.direction || undefined,
          mode: auditFilters.mode || undefined,
          limit: 100,
        });
        setAuditItems(res.items);
        setAuditTotal(res.total);
      } catch (err) {
        if (err instanceof ApiError) {
          setErrorBanner(err.message);
        }
      } finally {
        setAuditLoading(false);
      }
    },
    [auditFilters],
  );

  // Initial load fallback + SSE real-time stream
  useEffect(() => {
    let active = true;

    void apiClient
      .listJunctions()
      .then((list) => {
        if (!active) return;
        const map: Record<string, JunctionSnapshot> = {};
        for (const j of list) map[j.id] = j;
        setJunctionsMap(map);
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof ApiError) setErrorBanner(err.message);
      });

    const source = new EventSource(apiClient.streamUrl);

    source.onopen = () => {
      if (!active) return;
      setSseStatus('CONNECTED');
      setErrorBanner((prev) =>
        prev?.includes('unreachable') || prev?.includes('stream') ? null : prev,
      );
    };

    source.onmessage = (msg) => {
      if (!active) return;
      const event = JSON.parse(msg.data) as StreamEvent;
      setSseStatus('CONNECTED');

      if (event.type === 'SNAPSHOT') {
        const map: Record<string, JunctionSnapshot> = {};
        for (const j of event.junctions) map[j.id] = j;
        setJunctionsMap(map);
        if (!map[selectedIdRef.current] && event.junctions[0]) {
          setSelectedId(event.junctions[0].id);
        }
      } else if (event.type === 'JUNCTION_UPDATED') {
        setJunctionsMap((prev) => ({
          ...prev,
          [event.junction.id]: event.junction,
        }));
        if (event.junction.id === selectedIdRef.current) {
          void fetchAudit(event.junction.id);
        }
      }
    };

    source.onerror = () => {
      if (!active) return;
      setSseStatus('OFFLINE');
      setErrorBanner(
        'Real-time SSE stream disconnected. Backend may be offline — attempting automatic reconnect.',
      );
    };

    return () => {
      active = false;
      source.close();
    };
  }, [fetchAudit]);

  // Refresh audit history when selected junction or filters change
  useEffect(() => {
    if (selectedJunction) {
      void fetchAudit(selectedJunction.id);
    }
  }, [selectedJunction?.id, fetchAudit]);

  // Smooth local countdown clock for phase clearance / TTL timers
  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 250);
    return () => clearInterval(timer);
  }, []);

  async function runAction<T>(key: string, fn: () => Promise<T>): Promise<T | null> {
    setBusyKey(key);
    setErrorBanner(null);
    try {
      return await fn();
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Unexpected request failure';
      setErrorBanner(msg);
      return null;
    } finally {
      setBusyKey(null);
    }
  }

  async function handleArrive(params: {
    direction: Direction;
    vehicleType: VehicleType;
    vehicleId?: string;
    sequenceNo?: number;
  }) {
    if (!selectedJunction) return;
    const seq = vehicleSeqRef.current++;
    const vehicleId = params.vehicleId || `${params.vehicleType.toLowerCase().slice(0, 3)}-${seq}`;
    await runAction('arrive', async () => {
      const res = await apiClient.sendTelemetry({
        event_id: `evt-${crypto.randomUUID()}`,
        junction_id: selectedJunction.id,
        direction: params.direction,
        vehicle_id: vehicleId,
        vehicle_type: params.vehicleType,
        event_type: 'VEHICLE_ARRIVED',
        sequence_no: params.sequenceNo ?? 1,
        timestamp: Date.now(),
      });
      setJunctionsMap((prev) => ({ ...prev, [res.junction.id]: res.junction }));
    });
  }

  async function handleClearVehicle(vehicle: QueuedVehicle) {
    if (!selectedJunction) return;
    await runAction(`clear-${vehicle.vehicleId}`, async () => {
      const res = await apiClient.sendTelemetry({
        event_id: `evt-${crypto.randomUUID()}`,
        junction_id: selectedJunction.id,
        direction: vehicle.direction,
        vehicle_id: vehicle.vehicleId,
        vehicle_type: vehicle.vehicleType,
        event_type: 'VEHICLE_CLEARED',
        sequence_no: vehicle.lastSequenceNo + 1,
        timestamp: Date.now(),
      });
      setJunctionsMap((prev) => ({ ...prev, [res.junction.id]: res.junction }));
    });
  }

  async function handleClearLatest(direction: Direction) {
    if (!selectedJunction) return;
    const list = selectedJunction.queues[direction];
    const target = list[0];
    await runAction(`clear-${direction}`, async () => {
      const res = await apiClient.sendTelemetry({
        event_id: `evt-${crypto.randomUUID()}`,
        junction_id: selectedJunction.id,
        direction,
        vehicle_id: target ? target.vehicleId : `phantom-${direction.toLowerCase()}`,
        vehicle_type: target ? target.vehicleType : 'FORKLIFT',
        event_type: 'VEHICLE_CLEARED',
        sequence_no: target ? target.lastSequenceNo + 1 : 1,
        timestamp: Date.now(),
      });
      setJunctionsMap((prev) => ({ ...prev, [res.junction.id]: res.junction }));
    });
  }

  async function handleCommand(
    command: 'MANUAL_GREEN_REQUEST' | 'RETURN_TO_AUTOMATIC' | 'RESET_FAIL_SAFE',
    axis?: Axis,
  ) {
    if (!selectedJunction) return;
    await runAction(`cmd-${command}`, async () => {
      const res = await apiClient.sendCommand(selectedJunction.id, {
        command,
        axis,
        operator_id: 'console-operator',
      });
      setJunctionsMap((prev) => ({ ...prev, [res.junction.id]: res.junction }));
    });
  }

  async function handleControllerReport(params: {
    status: 'ACK' | 'NACK' | 'OFFLINE' | 'ONLINE';
    delayMs?: number;
    allRedActual?: boolean;
    reason?: string;
  }) {
    if (!selectedJunction) return;
    await runAction(`plc-${params.status}`, async () => {
      const res = await apiClient.sendControllerAck({
        junction_id: selectedJunction.id,
        command_id: selectedJunction.pendingCommand?.commandId,
        status: params.status,
        delay_ms: params.delayMs,
        actual_signals: params.allRedActual
          ? { north: 'RED', south: 'RED', east: 'RED', west: 'RED' }
          : undefined,
        reason: params.reason,
      });
      setJunctionsMap((prev) => ({ ...prev, [res.junction.id]: res.junction }));
    });
  }

  async function handleToggleSimMode(simMode: 'AUTO_ACK' | 'MANUAL_ACK') {
    if (!selectedJunction) return;
    await runAction(`sim-${simMode}`, async () => {
      const updated = await apiClient.setControllerSimMode({
        junction_id: selectedJunction.id,
        sim_mode: simMode,
      });
      setJunctionsMap((prev) => ({ ...prev, [updated.id]: updated }));
    });
  }

  async function handleCreateJunction(input: {
    id: string;
    name: string;
    description?: string;
  }) {
    const created = await runAction('create-junction', async () => {
      const j = await apiClient.createJunction(input);
      setJunctionsMap((prev) => ({ ...prev, [j.id]: j }));
      setSelectedId(j.id);
      return j;
    });
    if (created) {
      setModalOpen(false);
    }
  }

  async function handleStressTest(): Promise<StressTestEntry[]> {
    if (!selectedJunction) return [];
    setBusyKey('stress');
    setErrorBanner(null);

    const tag = Date.now();
    const sharedEventId = `stress-dup-${tag}`;
    const jId = selectedJunction.id;

    try {
      const calls: Array<{ label: string; run: () => Promise<string> }> = [
        {
          label: '1. TRUCK NORTH Arrived',
          run: async () => {
            const r = await apiClient.sendTelemetry({
              event_id: sharedEventId,
              junction_id: jId,
              direction: 'NORTH',
              vehicle_id: `stress-trk-${tag}`,
              vehicle_type: 'TRUCK',
              event_type: 'VEHICLE_ARRIVED',
              sequence_no: 1,
              timestamp: Date.now(),
            });
            return `200 ${r.status}`;
          },
        },
        {
          label: '2. Duplicate Event Retry (same event_id)',
          run: async () => {
            const r = await apiClient.sendTelemetry({
              event_id: sharedEventId,
              junction_id: jId,
              direction: 'NORTH',
              vehicle_id: `stress-trk-${tag}`,
              vehicle_type: 'TRUCK',
              event_type: 'VEHICLE_ARRIVED',
              sequence_no: 1,
              timestamp: Date.now(),
            });
            return `200 ${r.status}`;
          },
        },
        {
          label: '3. FORKLIFT EAST Arrived',
          run: async () => {
            const r = await apiClient.sendTelemetry({
              event_id: `stress-frk-${tag}`,
              junction_id: jId,
              direction: 'EAST',
              vehicle_id: `stress-frk-${tag}`,
              vehicle_type: 'FORKLIFT',
              event_type: 'VEHICLE_ARRIVED',
              sequence_no: 1,
              timestamp: Date.now(),
            });
            return `200 ${r.status}`;
          },
        },
        {
          label: '4. MANUAL_GREEN_REQUEST (EW)',
          run: async () => {
            const r = await apiClient.sendCommand(jId, {
              command: 'MANUAL_GREEN_REQUEST',
              axis: 'EW',
              operator_id: 'stress-test',
            });
            return `200 ${r.status}`;
          },
        },
        {
          label: '5. EMERGENCY SOUTH Arrived',
          run: async () => {
            const r = await apiClient.sendTelemetry({
              event_id: `stress-emg-${tag}`,
              junction_id: jId,
              direction: 'SOUTH',
              vehicle_id: `stress-emg-${tag}`,
              vehicle_type: 'EMERGENCY',
              event_type: 'VEHICLE_ARRIVED',
              sequence_no: 1,
              timestamp: Date.now(),
            });
            return `200 ${r.status}`;
          },
        },
      ];

      const settled = await Promise.allSettled(calls.map((c) => c.run()));
      return settled.map((res, idx) => {
        const label = calls[idx]?.label ?? `Request ${idx + 1}`;
        if (res.status === 'fulfilled') {
          return { label, status: res.value, ok: true };
        }
        const err = res.reason;
        const statusText =
          err instanceof ApiError ? `${err.status} ${err.code}` : 'FAILED';
        return { label, status: statusText, ok: false };
      });
    } finally {
      setBusyKey(null);
      void fetchAudit(jId);
    }
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      {/* Header */}
      <header className="border-b border-slate-800 bg-slate-900/90">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
              <Factory className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-bold tracking-tight text-white">
                Factory Logistics & Bay Interlock Console
              </h1>
              <p className="text-[11px] text-slate-400">
                Event-Driven Safety Interlock • Desired vs. Actual PLC Telemetry
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* Junction Switcher */}
            <select
              aria-label="Select junction"
              value={selectedJunction?.id ?? ''}
              onChange={(e) => setSelectedId(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-semibold text-slate-100"
            >
              {junctionsList.map((j) => (
                <option key={j.id} value={j.id}>
                  {j.name} ({j.mode})
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => setModalOpen(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-100 hover:bg-slate-700"
            >
              <Plus className="h-3.5 w-3.5" />
              New Junction
            </button>

            <div
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${
                sseStatus === 'CONNECTED'
                  ? 'border-emerald-500/40 bg-emerald-950/50 text-emerald-300'
                  : sseStatus === 'CONNECTING'
                    ? 'border-amber-500/40 bg-amber-950/40 text-amber-300'
                    : 'border-rose-500/40 bg-rose-950/50 text-rose-300'
              }`}
            >
              {sseStatus === 'CONNECTED' ? (
                <Wifi className="h-3.5 w-3.5" />
              ) : (
                <WifiOff className="h-3.5 w-3.5" />
              )}
              {sseStatus === 'CONNECTED'
                ? 'LIVE SSE'
                : sseStatus === 'CONNECTING'
                  ? 'CONNECTING'
                  : 'OFFLINE'}
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-5 px-4 py-5">
        {errorBanner && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-rose-500/60 bg-rose-950/50 px-4 py-2.5 text-xs text-rose-200">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
              <span>{errorBanner}</span>
            </div>
            <button
              type="button"
              onClick={() => setErrorBanner(null)}
              className="rounded p-1 hover:bg-rose-900/60"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {!selectedJunction ? (
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-8 text-center text-sm text-slate-400">
            {sseStatus === 'OFFLINE'
              ? 'Unable to load junctions because the backend server is offline.'
              : 'Loading junction telemetry...'}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              <div className="lg:col-span-7">
                <IntersectionView
                  junction={selectedJunction}
                  nowMs={nowMs}
                  onClearVehicle={handleClearVehicle}
                  busyKey={busyKey}
                />
              </div>

              <div className="lg:col-span-5">
                <SimulationPanel
                  junction={selectedJunction}
                  busyKey={busyKey}
                  onArrive={handleArrive}
                  onClearLatest={handleClearLatest}
                  onCommand={handleCommand}
                  onControllerReport={handleControllerReport}
                  onToggleSimMode={handleToggleSimMode}
                  onRunStressTest={handleStressTest}
                />
              </div>
            </div>

            <AuditLogPanel
              items={auditItems}
              total={auditTotal}
              loading={auditLoading}
              filters={auditFilters}
              onFiltersChange={setAuditFilters}
              onRefresh={() => void fetchAudit(selectedJunction.id)}
            />
          </>
        )}
      </main>

      <NewJunctionModal
        open={modalOpen}
        submitting={busyKey === 'create-junction'}
        onClose={() => setModalOpen(false)}
        onCreate={handleCreateJunction}
      />
    </div>
  );
}
