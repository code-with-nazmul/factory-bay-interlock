import type { ServerResponse } from 'node:http';
import type { AuditLogEntry, JunctionSnapshot, StreamEvent } from '@interlock/shared';

export class SseBroadcaster {
  private readonly clients = new Set<ServerResponse>();
  private readonly keepAliveInterval: ReturnType<typeof setInterval>;

  constructor(keepAliveMs = 20_000) {
    this.keepAliveInterval = setInterval(() => {
      for (const res of this.clients) {
        if (!res.writableEnded) {
          res.write(': keepalive\n\n');
        }
      }
    }, keepAliveMs);
  }

  addClient(res: ServerResponse, initialJunctions: JunctionSnapshot[]): () => void {
    this.clients.add(res);
    this.sendEvent(res, {
      type: 'SNAPSHOT',
      junctions: initialJunctions,
      timestampMs: Date.now(),
    });

    return () => {
      this.clients.delete(res);
    };
  }

  broadcastJunctionUpdate(
    junction: JunctionSnapshot,
    latestAudit?: AuditLogEntry,
  ): void {
    const event: StreamEvent = {
      type: 'JUNCTION_UPDATED',
      junction,
      latestAudit,
      timestampMs: Date.now(),
    };
    for (const res of this.clients) {
      this.sendEvent(res, event);
    }
  }

  private sendEvent(res: ServerResponse, event: StreamEvent): void {
    if (res.writableEnded) {
      this.clients.delete(res);
      return;
    }
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  clientCount(): number {
    return this.clients.size;
  }

  closeAll(): void {
    clearInterval(this.keepAliveInterval);
    for (const res of this.clients) {
      if (!res.writableEnded) {
        res.end();
      }
    }
    this.clients.clear();
  }
}
