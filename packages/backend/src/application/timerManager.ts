import type { PendingCommand } from '@interlock/shared';
import type { DomainEffect, TimerKind } from '../domain/index.js';

interface ActiveTimer {
  handle: ReturnType<typeof setTimeout>;
  fireAtMs: number;
  token?: string;
}

export class NonBlockingTimerManager {
  private readonly timers = new Map<string, ActiveTimer>();

  private key(junctionId: string, kind: TimerKind): string {
    return `${junctionId}:${kind}`;
  }

  schedule(
    junctionId: string,
    kind: TimerKind,
    fireAtMs: number,
    nowMs: number,
    token: string | undefined,
    onFire: (junctionId: string, kind: TimerKind, token?: string) => void,
  ): void {
    this.cancel(junctionId, kind);
    const delayMs = Math.max(0, fireAtMs - nowMs);
    const key = this.key(junctionId, kind);

    const handle = setTimeout(() => {
      const current = this.timers.get(key);
      if (current?.handle === handle) {
        this.timers.delete(key);
      }
      onFire(junctionId, kind, token);
    }, delayMs);

    this.timers.set(key, { handle, fireAtMs, token });
  }

  cancel(junctionId: string, kind: TimerKind): void {
    const key = this.key(junctionId, kind);
    const existing = this.timers.get(key);
    if (existing) {
      clearTimeout(existing.handle);
      this.timers.delete(key);
    }
  }

  applyEffects(
    junctionId: string,
    effects: DomainEffect[],
    nowMs: number,
    handlers: {
      onTimerFire: (junctionId: string, kind: TimerKind, token?: string) => void;
      onSendCommand: (junctionId: string, command: PendingCommand) => void;
    },
  ): void {
    for (const effect of effects) {
      switch (effect.type) {
        case 'CANCEL_TIMER':
          this.cancel(junctionId, effect.kind);
          break;
        case 'SCHEDULE_TIMER':
          this.schedule(
            junctionId,
            effect.kind,
            effect.fireAtMs,
            nowMs,
            effect.token,
            handlers.onTimerFire,
          );
          break;
        case 'SEND_CONTROLLER_COMMAND':
          handlers.onSendCommand(junctionId, effect.command);
          break;
      }
    }
  }

  clearJunction(junctionId: string): void {
    const prefix = `${junctionId}:`;
    for (const [key, timer] of this.timers.entries()) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer.handle);
        this.timers.delete(key);
      }
    }
  }

  clearAll(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer.handle);
    }
    this.timers.clear();
  }

  activeTimerCount(): number {
    return this.timers.size;
  }
}
