export interface ComputedSyncTarget {
  path: string;
}

/** A database request covers all rows, including changes already in flight. */
export type ComputedSyncRequest = "database" | ReadonlySet<string>;

export interface ComputedSyncCoordinatorDeps<C, T extends ComputedSyncTarget = ComputedSyncTarget> {
  listTargets(): T[];
  selectRows(target: T, changes: readonly C[]): ComputedSyncRequest;
  syncTarget(path: string, shouldContinue: () => boolean, rows: ComputedSyncRequest, depth: number): Promise<void>;
  setTimer(callback: () => void, delay: number): number;
  clearTimer(timer: number): void;
  onError?(path: string, error: unknown): void;
  delayMs?: number;
}

/** One queue for full and embedded views. Keep paths, never record snapshots, during debounce. */
export class ComputedSyncCoordinator<C, T extends ComputedSyncTarget = ComputedSyncTarget> {
  private readonly pending = new Map<string, { rows: ComputedSyncRequest; depth: number; revisit?: number }>();
  // After a failed batch, repair on the next relevant edit without an automatic retry loop.
  private readonly needsFullSync = new Set<string>();
  private timer: number | null = null;
  private running = false;
  private activePath?: string;
  private destroyed = false;

  constructor(private readonly deps: ComputedSyncCoordinatorDeps<C, T>) {}

  requestChanges(changes: readonly C[], depth = 0, affectedFiles = 1): void {
    if (this.destroyed || !changes.length) return;
    let queued = false;
    const targets = this.deps.listTargets();
    // An acyclic chain may visit every affected file in each database.
    // Bound feedback without assuming the batch shrinks on every pass.
    if (depth > targets.length * affectedFiles) return;
    for (const target of targets) {
      const changed = this.deps.selectRows(target, changes);
      if (changed !== "database" && !changed.size) continue;
      const work = this.pending.get(target.path);
      if (depth && work && this.activePath === target.path) {
        // Do not interrupt a long write with its own disk reconciliation.
        work.revisit = Math.min(work.revisit ?? depth, depth);
        continue;
      }
      const previous = work?.rows;
      const rows = work?.revisit || previous === "database" || changed === "database" || this.needsFullSync.has(target.path)
        ? "database" : new Set([...(previous ?? []), ...changed]);
      this.pending.set(target.path, { rows, depth: Math.min(work?.depth ?? depth, depth) });
      queued = true;
    }
    if (queued) this.schedule();
  }

  requestAll(): void {
    if (this.destroyed) return;
    this.pending.clear();
    this.needsFullSync.clear();
    for (const target of this.deps.listTargets()) this.pending.set(target.path, { rows: "database", depth: 0 });
    this.schedule();
  }

  requestPath(path: string): void {
    if (this.destroyed || !path) return;
    this.invalidatePath(path);
    if (!this.deps.listTargets().some(target => target.path === path)) return;
    this.pending.set(path, { rows: "database", depth: 0 });
    this.schedule();
  }

  async flushNow(): Promise<void> {
    if (this.destroyed || this.running || !this.pending.size) return;
    this.clearScheduledTimer();
    this.running = true;
    try {
      for (const [path, work] of Array.from(this.pending)) {
        // New changes replace the work object and merge its paths. Only the
        // exact batch we started can write or remove itself on completion.
        const active = () => this.pending.get(path) === work;
        if (!active()) continue;
        try {
          this.activePath = path;
          await this.deps.syncTarget(path, active, work.rows, work.depth);
          if (active()) this.needsFullSync.delete(path);
        } catch (error) {
          if (active()) this.needsFullSync.add(path);
          this.deps.onError?.(path, error);
        } finally {
          this.activePath = undefined;
          if (active()) {
            if (work.revisit) this.pending.set(path, { rows: "database", depth: work.revisit });
            else this.pending.delete(path);
          }
        }
      }
    } finally {
      this.running = false;
      this.schedule();
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.pending.clear();
    this.needsFullSync.clear();
    this.clearScheduledTimer();
  }

  private schedule(): void {
    if (this.destroyed || this.running || !this.pending.size) return;
    this.clearScheduledTimer();
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      void this.flushNow();
    }, this.deps.delayMs ?? 5000);
  }

  invalidatePath(path: string): void {
    this.needsFullSync.delete(path);
    this.pending.delete(path);
  }

  private clearScheduledTimer(): void {
    if (this.timer === null) return;
    this.deps.clearTimer(this.timer);
    this.timer = null;
  }
}
