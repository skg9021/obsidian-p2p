import { Clock, LocalStore } from '../ports';

export interface OutboxEntry {
  id: string;
  docId: string;
  bytes: Uint8Array;
  bridgeK?: number;
  blobHash?: string;
  blobBytes?: Uint8Array;
  createdAt: number;
}

export interface AppendOutboxInput {
  docId: string;
  bytes: Uint8Array;
  bridgeK?: number;
  blobHash?: string;
  blobBytes?: Uint8Array;
}

const defaultClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function parseCounterFromId(id: string): number {
  const dash = id.lastIndexOf('-');
  if (dash === -1) return 0;
  const parsed = Number.parseInt(id.slice(dash + 1), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Crash-safe local outbox persisted in `LocalStore('outbox')` (G5 / §9).
 *
 * Each local update is persisted before being acknowledged as saved; entries
 * are removed only after a confirmed bucket `PUT`.
 */
export class Outbox {
  private readonly localStore: LocalStore;
  private readonly clock: Clock;
  private initialized = false;
  private counter = 0;
  private readonly inFlightAppends = new Set<Promise<OutboxEntry>>();

  constructor(localStore: LocalStore, clock: Clock = defaultClock) {
    this.localStore = localStore;
    this.clock = clock;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    this.initialized = true;
    const existingKeys = await this.localStore.keys('outbox');
    let maxCounter = 0;
    for (const key of existingKeys) {
      const c = parseCounterFromId(key);
      if (c > maxCounter) {
        maxCounter = c;
      }
    }
    if (maxCounter > this.counter) {
      this.counter = maxCounter;
    }
  }

  /**
   * Appends one entry to `LocalStore('outbox')` and awaits persistence.
   */
  append(input: AppendOutboxInput): Promise<OutboxEntry> {
    const task = (async (): Promise<OutboxEntry> => {
      await this.ensureInitialized();
      const createdAt = this.clock.now();
      this.counter += 1;
      const id = `${String(Math.max(0, Math.floor(createdAt))).padStart(16, '0')}-${String(this.counter).padStart(8, '0')}`;

      const entry: OutboxEntry = {
        id,
        docId: input.docId,
        bytes: new Uint8Array(input.bytes),
        ...(input.bridgeK !== undefined ? { bridgeK: input.bridgeK } : {}),
        ...(input.blobHash !== undefined ? { blobHash: input.blobHash } : {}),
        ...(input.blobBytes !== undefined ? { blobBytes: new Uint8Array(input.blobBytes) } : {}),
        createdAt,
      };

      await this.localStore.put<OutboxEntry>('outbox', id, entry);
      return entry;
    })();

    this.inFlightAppends.add(task);
    void task.then(
      () => this.inFlightAppends.delete(task),
      () => this.inFlightAppends.delete(task),
    );
    return task;
  }

  /**
   * Waits for all in-flight `append()` writes (e.g. triggered from synchronous
   * Loro `subscribeLocalUpdates` callbacks) to finish persisting.
   */
  async drain(): Promise<void> {
    while (this.inFlightAppends.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightAppends));
    }
  }

  async peekAll(): Promise<OutboxEntry[]> {
    const raw = await this.localStore.entries<OutboxEntry>('outbox');
    raw.sort((a, b) => compareLex(a[0], b[0]));
    return raw.map(([, entry]) => ({
      ...entry,
      bytes: new Uint8Array(entry.bytes),
      ...(entry.blobBytes !== undefined ? { blobBytes: new Uint8Array(entry.blobBytes) } : {}),
    }));
  }

  async remove(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    await this.localStore.deleteMany('outbox', ids);
  }

  async hasPending(docId: string): Promise<boolean> {
    const entries = await this.localStore.entries<OutboxEntry>('outbox');
    for (const [, entry] of entries) {
      if (entry.docId === docId) {
        return true;
      }
    }
    return false;
  }

  async count(): Promise<number> {
    const keys = await this.localStore.keys('outbox');
    return keys.length;
  }

  async oldestAt(): Promise<number | null> {
    const entries = await this.localStore.entries<OutboxEntry>('outbox');
    if (entries.length === 0) {
      return null;
    }
    let oldest = Infinity;
    for (const [, entry] of entries) {
      if (typeof entry.createdAt === 'number' && entry.createdAt < oldest) {
        oldest = entry.createdAt;
      }
    }
    return Number.isFinite(oldest) ? oldest : null;
  }
}
