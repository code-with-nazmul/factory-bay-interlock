import type {
  AuditLogEntry,
  CommandResponse,
  ControllerAckInput,
  ControllerAckResponse,
  ControllerSimModeInput,
  CreateJunctionInput,
  JunctionSnapshot,
  OperatorCommandInput,
  TelemetryEventInput,
  TelemetryResponse,
} from '@interlock/shared';

const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly isNetworkError = false,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
  } catch {
    throw new ApiError(
      0,
      'NETWORK_ERROR',
      'Backend API is unreachable. Check that the server is running.',
      true,
    );
  }

  const text = await res.text();
  const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};

  if (!res.ok) {
    throw new ApiError(
      res.status,
      String(data.error ?? 'API_ERROR'),
      String(data.message ?? `Request failed with status ${res.status}`),
    );
  }

  return data as T;
}

export const apiClient = {
  streamUrl: `${API_BASE}/api/events/stream`,

  async listJunctions(): Promise<JunctionSnapshot[]> {
    const res = await requestJson<{ junctions: JunctionSnapshot[] }>('/api/junctions');
    return res.junctions;
  },

  async createJunction(input: CreateJunctionInput): Promise<JunctionSnapshot> {
    const res = await requestJson<{ junction: JunctionSnapshot }>('/api/junctions', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.junction;
  },

  async sendTelemetry(input: TelemetryEventInput): Promise<TelemetryResponse> {
    return requestJson<TelemetryResponse>('/api/telemetry/events', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async sendCommand(
    junctionId: string,
    input: OperatorCommandInput,
  ): Promise<CommandResponse> {
    return requestJson<CommandResponse>(
      `/api/junctions/${encodeURIComponent(junctionId)}/commands`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  },

  async sendControllerAck(input: ControllerAckInput): Promise<ControllerAckResponse> {
    return requestJson<ControllerAckResponse>('/api/controller/ack', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async setControllerSimMode(input: ControllerSimModeInput): Promise<JunctionSnapshot> {
    const res = await requestJson<{ junction: JunctionSnapshot }>('/api/controller/mode', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.junction;
  },

  async getAuditHistory(
    junctionId: string,
    filters: {
      event_type?: string;
      direction?: string;
      mode?: string;
      limit?: number;
    },
  ): Promise<{ items: AuditLogEntry[]; total: number }> {
    const params = new URLSearchParams();
    if (filters.event_type) params.set('event_type', filters.event_type);
    if (filters.direction) params.set('direction', filters.direction);
    if (filters.mode) params.set('mode', filters.mode);
    params.set('limit', String(filters.limit ?? 100));
    const qs = params.toString();
    return requestJson<{ items: AuditLogEntry[]; total: number }>(
      `/api/junctions/${encodeURIComponent(junctionId)}/history?${qs}`,
    );
  },
};
