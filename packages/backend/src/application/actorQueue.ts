/**
 * Serializes all state-mutating work per junctionId into a FIFO async queue
 * while allowing different junctions to execute in parallel.
 */
export class PerJunctionActorQueue {
  private readonly chains = new Map<string, Promise<unknown>>();

  enqueue<T>(junctionId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(junctionId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    const cleanup = next.then(
      () => undefined,
      () => undefined,
    );

    this.chains.set(junctionId, cleanup);
    void cleanup.then(() => {
      if (this.chains.get(junctionId) === cleanup) {
        this.chains.delete(junctionId);
      }
    });

    return next;
  }

  activeJunctionCount(): number {
    return this.chains.size;
  }
}
