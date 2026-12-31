import { LocalStore } from '../ports';
import type { ReadableObservable } from '../sync-core';
import { compareLex } from './store-utils';

export const META_QUARANTINE_KEY = 'quarantine';

export type QuarantineReason =
  | 'unknown-device'
  | 'removed'
  | 'foreign-peer'
  | 'bad-signature'
  | 'no-key';

export interface QuarantineEntry {
  key: string;
  deviceId: string;
  seq: number;
  reason: QuarantineReason;
  firstSeenAt: number;
}

export type QuarantineRecheckOutcome = 'accepted' | 'still-quarantined' | 'missing';

export type QuarantineTryAccept = (
  entry: QuarantineEntry,
) => Promise<QuarantineRecheckOutcome>;

const VALID_REASONS: ReadonlySet<string> = new Set<QuarantineReason>([
  'unknown-device',
  'removed',
  'foreign-peer',
  'bad-signature',
  'no-key',
]);

function isValidEntry(raw: unknown): raw is QuarantineEntry {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const e = raw as Record<string, unknown>;
  return (
    typeof e.key === 'string' && e.key.length > 0 &&
    typeof e.deviceId === 'string' && e.deviceId.length > 0 &&
    typeof e.seq === 'number' && Number.isInteger(e.seq) && e.seq >= 0 &&
    typeof e.reason === 'string' && VALID_REASONS.has(e.reason) &&
    typeof e.firstSeenAt === 'number' && Number.isFinite(e.firstSeenAt)
  );
}

function compareEntries(a: QuarantineEntry, b: QuarantineEntry): number {
  return compareLex(a.deviceId, b.deviceId) || a.seq - b.seq || compareLex(a.key, b.key);
}

/**
 * Persistent quarantine store for held-back remote batches (§5, G10, G18).
 * Persisted in `LocalStore('meta', 'quarantine')`.
 */
export class Quarantine {
  private readonly entries = new Map<string, QuarantineEntry>();
  private readonly listeners = new Set<(value: QuarantineEntry[]) => void>();
  private loaded = false;
  private loadPromise: Promise<void> | null = null;

  readonly quarantine$: ReadableObservable<QuarantineEntry[]>;

  constructor(private readonly localStore: LocalStore) {
    this.quarantine$ = {
      get: () => this.list(),
      subscribe: (listener) => {
        this.listeners.add(listener);
        listener(this.list());
        return () => {
          this.listeners.delete(listener);
        };
      },
    };
  }

  private emit(snapshot?: QuarantineEntry[]): void {
    const base = snapshot ?? this.list();
    for (const listener of this.listeners) {
      listener(base.map((e) => ({ ...e })));
    }
  }

  private async persistAndEmit(): Promise<void> {
    const snapshot = this.list();
    await this.localStore.put<QuarantineEntry[]>('meta', META_QUARANTINE_KEY, snapshot);
    this.emit(snapshot);
  }

  private async loadFromStore(): Promise<void> {
    const saved = await this.localStore.get<QuarantineEntry[]>('meta', META_QUARANTINE_KEY);
    this.entries.clear();
    if (Array.isArray(saved)) {
      for (const raw of saved) {
        if (isValidEntry(raw)) {
          this.entries.set(raw.key, {
            key: raw.key,
            deviceId: raw.deviceId,
            seq: raw.seq,
            reason: raw.reason,
            firstSeenAt: raw.firstSeenAt,
          });
        }
      }
    }
    this.loaded = true;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromStore().finally(() => {
        this.loadPromise = null;
      });
    }
    await this.loadPromise;
  }

  async load(): Promise<QuarantineEntry[]> {
    if (this.loadPromise) await this.loadPromise;
    await this.loadFromStore();
    const snapshot = this.list();
    this.emit(snapshot);
    return snapshot;
  }

  async add(entry: QuarantineEntry): Promise<void> {
    await this.ensureLoaded();
    const prev = this.entries.get(entry.key);
    const next: QuarantineEntry = {
      key: entry.key,
      deviceId: entry.deviceId,
      seq: entry.seq,
      reason: entry.reason,
      firstSeenAt: prev ? Math.min(prev.firstSeenAt, entry.firstSeenAt) : entry.firstSeenAt,
    };
    if (
      prev &&
      prev.deviceId === next.deviceId &&
      prev.seq === next.seq &&
      prev.reason === next.reason &&
      prev.firstSeenAt === next.firstSeenAt
    ) {
      return;
    }
    this.entries.set(next.key, next);
    await this.persistAndEmit();
  }

  list(): QuarantineEntry[] {
    return Array.from(this.entries.values())
      .sort(compareEntries)
      .map((e) => ({ ...e }));
  }

  lowestSeqByDevice(): Record<string, number> {
    const lowest: Record<string, number> = {};
    for (const entry of this.entries.values()) {
      const prev = lowest[entry.deviceId];
      if (prev === undefined || entry.seq < prev) {
        lowest[entry.deviceId] = entry.seq;
      }
    }
    return lowest;
  }

  async recheck(tryAccept: QuarantineTryAccept): Promise<string[]> {
    await this.ensureLoaded();
    const snapshot = this.list();
    if (snapshot.length === 0) return [];
    const accepted: string[] = [];
    let changed = false;
    try {
      for (const entry of snapshot) {
        if (!this.entries.has(entry.key)) continue;
        const outcome = await tryAccept({ ...entry });
        if (outcome === 'accepted') {
          accepted.push(entry.key);
          if (this.entries.delete(entry.key)) changed = true;
        } else if (outcome === 'missing') {
          if (this.entries.delete(entry.key)) changed = true;
        }
      }
    } finally {
      if (changed) await this.persistAndEmit();
    }
    return accepted;
  }

  async drop(keys: readonly string[]): Promise<void> {
    await this.ensureLoaded();
    let removed = false;
    for (const key of keys) {
      if (this.entries.delete(key)) removed = true;
    }
    if (removed) await this.persistAndEmit();
  }
}
