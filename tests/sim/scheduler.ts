import { ObjectStoreOp } from '../../src/core/ports';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';

export interface FaultInjectionConfig {
  /** Probability of injecting a dropped request (`failNext`) per step. */
  dropRequestProb?: number;
  /** Probability of toggling duplicated `list()` results per step. */
  duplicateListProb?: number;
  /** Probability of setting a new reorder seed on `list()` per step. */
  reorderListProb?: number;
  /** Maximum object visibility delay in ms (0 disables visibility delay). */
  maxVisibilityDelayMs?: number;
  /** Operations eligible for injected `failNext` errors. */
  dropOps?: readonly ObjectStoreOp[];
}

export interface InjectedFaultSummary {
  droppedOp?: ObjectStoreOp;
  duplicateList: boolean;
  reorderSeed: number | null;
  visibilityDelayMs: number;
}

/**
 * Deterministic seeded PRNG (Mulberry32), action interleaver, and fault
 * injector for multi-device simulation tests.
 */
export class Scheduler {
  private state: number;

  constructor(public readonly seed: number) {
    this.state = seed >>> 0;
  }

  /** Returns a float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Returns an integer in [min, max] inclusive. */
  int(min: number, max: number): number {
    if (max <= min) {
      return min;
    }
    return min + Math.floor(this.next() * (max - min + 1));
  }

  bool(probability = 0.5): boolean {
    return this.next() < probability;
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new Error('Cannot pick from an empty array');
    }
    return items[this.int(0, items.length - 1)];
  }

  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out;
  }

  /**
   * Deterministically injects `InMemoryObjectStore` faults (dropped requests,
   * duplicated list results, reordered list results, and delayed object
   * visibility) driven by this scheduler's seeded PRNG.
   */
  injectStoreFaults(
    store: InMemoryObjectStore,
    config: FaultInjectionConfig = {},
  ): InjectedFaultSummary {
    const dropRequestProb = config.dropRequestProb ?? 0.35;
    const duplicateListProb = config.duplicateListProb ?? 0.5;
    const reorderListProb = config.reorderListProb ?? 0.5;
    const maxVisibilityDelayMs = config.maxVisibilityDelayMs ?? 500;
    const dropOps = config.dropOps ?? (['put', 'get', 'list'] as const);

    let droppedOp: ObjectStoreOp | undefined;
    if (dropOps.length > 0 && this.bool(dropRequestProb)) {
      droppedOp = this.pick(dropOps);
      store.failNext(droppedOp, 1, 503);
    }

    const duplicateList = this.bool(duplicateListProb);
    store.setDuplicateListResults(duplicateList);

    const reorderSeed = this.bool(reorderListProb) ? this.int(1, 0x7fffffff) : null;
    store.setReorderListResults(reorderSeed);

    const visibilityDelayMs =
      maxVisibilityDelayMs > 0 ? this.int(0, maxVisibilityDelayMs) : 0;
    store.delayVisibility(visibilityDelayMs);

    return {
      droppedOp,
      duplicateList,
      reorderSeed,
      visibilityDelayMs,
    };
  }
}
