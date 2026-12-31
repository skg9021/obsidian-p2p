import { LoroDoc } from 'loro-crdt';
import { Clock, LocalStore } from '../ports';

export interface NoteLocalUpdate {
  docId: string;
  bytes: Uint8Array;
  bridgeK?: number;
}

export interface NoteStoreOptions {
  localStore: LocalStore;
  mainPeer: bigint;
  clock: Clock;
  maxLruNoteDocs?: number;
  saveDebounceMs?: number;
  onLocalUpdate?: (update: NoteLocalUpdate) => void;
}

interface CachedNote {
  doc: LoroDoc;
  unsubscribe: () => void;
  dirty: boolean;
  saveTimer: unknown | undefined;
}

const DEFAULT_MAX_LRU = 50;
const DEFAULT_SAVE_DEBOUNCE_MS = 2000;

/**
 * Manages per-note `LoroDoc` instances backed by `LocalStore('notes')`, using
 * an O(1) `Map`-based LRU cache and debounced persistence.
 *
 * Local updates are forwarded to `onLocalUpdate` (the outbox callback) without
 * touching `vaultDoc.lastEdit` per keystroke.
 */
export class NoteStore {
  private readonly localStore: LocalStore;
  private readonly mainPeer: bigint;
  private readonly clock: Clock;
  private readonly maxLru: number;
  private readonly saveDebounceMs: number;
  private readonly onLocalUpdate?: (update: NoteLocalUpdate) => void;

  // JS Map preserves insertion order: oldest entry is first, MRU is last.
  private readonly cache = new Map<string, CachedNote>();
  // Single-flight deduplication for concurrent loads of the same uncached docId.
  private readonly inFlight = new Map<string, Promise<LoroDoc>>();

  constructor(opts: NoteStoreOptions) {
    this.localStore = opts.localStore;
    this.mainPeer = opts.mainPeer;
    this.clock = opts.clock;
    this.maxLru = Math.max(1, opts.maxLruNoteDocs ?? DEFAULT_MAX_LRU);
    this.saveDebounceMs = Math.max(0, opts.saveDebounceMs ?? DEFAULT_SAVE_DEBOUNCE_MS);
    this.onLocalUpdate = opts.onLocalUpdate;
  }

  get peerId(): bigint {
    return this.mainPeer;
  }

  cacheSize(): number {
    return this.cache.size;
  }

  private touch(docId: string, entry: CachedNote): void {
    this.cache.delete(docId);
    this.cache.set(docId, entry);
  }

  private scheduleSave(docId: string, entry: CachedNote): void {
    entry.dirty = true;
    if (entry.saveTimer !== undefined) {
      this.clock.clearTimeout(entry.saveTimer);
    }
    entry.saveTimer = this.clock.setTimeout(() => {
      entry.saveTimer = undefined;
      void this.persistEntry(docId, entry);
    }, this.saveDebounceMs);
  }

  private async persistEntry(docId: string, entry: CachedNote): Promise<void> {
    if (!entry.dirty) {
      return;
    }
    entry.dirty = false;
    const snapshot = entry.doc.export({ mode: 'snapshot' });
    await this.localStore.put('notes', docId, snapshot);
  }

  private async evictIfNeeded(): Promise<void> {
    while (this.cache.size >= this.maxLru) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const entry = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (entry) {
        if (entry.saveTimer !== undefined) {
          this.clock.clearTimeout(entry.saveTimer);
          entry.saveTimer = undefined;
        }
        entry.unsubscribe();
        await this.persistEntry(oldestKey, entry);
      }
    }
  }

  async has(docId: string): Promise<boolean> {
    if (this.cache.has(docId)) {
      return true;
    }
    const stored = await this.localStore.get<Uint8Array>('notes', docId);
    return stored !== undefined;
  }

  async get(docId: string): Promise<LoroDoc> {
    const existing = this.cache.get(docId);
    if (existing) {
      this.touch(docId, existing);
      return existing.doc;
    }

    const pending = this.inFlight.get(docId);
    if (pending) {
      return pending;
    }

    const loadPromise = (async (): Promise<LoroDoc> => {
      await this.evictIfNeeded();

      const doc = new LoroDoc();
      doc.setPeerId(this.mainPeer);
      doc.setRecordTimestamp(true);

      const stored = await this.localStore.get<Uint8Array>('notes', docId);
      if (stored && stored.length > 0) {
        doc.import(stored);
      }

      const entry: CachedNote = {
        doc,
        unsubscribe: () => undefined,
        dirty: false,
        saveTimer: undefined,
      };

      entry.unsubscribe = doc.subscribeLocalUpdates((bytes) => {
        this.scheduleSave(docId, entry);
        this.onLocalUpdate?.({ docId, bytes });
      });

      this.cache.set(docId, entry);
      return doc;
    })();

    this.inFlight.set(docId, loadPromise);
    try {
      return await loadPromise;
    } finally {
      if (this.inFlight.get(docId) === loadPromise) {
        this.inFlight.delete(docId);
      }
    }
  }

  /**
   * Imports a deterministic genesis update into `docId` and forwards it to
   * `onLocalUpdate` so it is queued for upload (Loro's `import` does not
   * trigger `subscribeLocalUpdates`).
   */
  async applyGenesis(docId: string, genesisBytes: Uint8Array): Promise<LoroDoc> {
    const doc = await this.get(docId);
    const entry = this.cache.get(docId);
    if (genesisBytes.length > 0) {
      doc.import(genesisBytes);
      if (entry) {
        this.scheduleSave(docId, entry);
      }
      this.onLocalUpdate?.({ docId, bytes: genesisBytes });
    }
    return doc;
  }

  /**
   * Imports ops produced on a local `forkAt(base.frontier)` into `docId` and
   * forwards them to `onLocalUpdate` so 3-way merged disk edits are queued
   * for upload.
   */
  async importLocalFork(
    docId: string,
    forkBytes: Uint8Array,
    bridgeK?: number,
  ): Promise<LoroDoc> {
    const doc = await this.get(docId);
    const entry = this.cache.get(docId);
    if (forkBytes.length > 0) {
      doc.import(forkBytes);
      if (entry) {
        this.scheduleSave(docId, entry);
      }
      this.onLocalUpdate?.({
        docId,
        bytes: forkBytes,
        ...(bridgeK !== undefined ? { bridgeK } : {}),
      });
    }
    return doc;
  }

  /**
   * Imports remote updates into `docId` and schedules persistence without
   * emitting to `onLocalUpdate`.
   */
  async importUpdate(docId: string, bytes: Uint8Array): Promise<void> {
    if (bytes.length === 0) {
      return;
    }
    const doc = await this.get(docId);
    doc.import(bytes);
    const entry = this.cache.get(docId);
    if (entry) {
      this.scheduleSave(docId, entry);
    }
  }

  async importBatch(docId: string, batches: Uint8Array[]): Promise<void> {
    const nonEmpty = batches.filter((b) => b.length > 0);
    if (nonEmpty.length === 0) {
      return;
    }
    const doc = await this.get(docId);
    doc.importBatch(nonEmpty);
    const entry = this.cache.get(docId);
    if (entry) {
      this.scheduleSave(docId, entry);
    }
  }

  /**
   * Drops a note from RAM and `LocalStore('notes')` (used by `Free up space`).
   */
  async drop(docId: string): Promise<void> {
    const entry = this.cache.get(docId);
    if (entry) {
      if (entry.saveTimer !== undefined) {
        this.clock.clearTimeout(entry.saveTimer);
        entry.saveTimer = undefined;
      }
      entry.dirty = false;
      entry.unsubscribe();
      this.cache.delete(docId);
    }
    await this.localStore.delete('notes', docId);
  }

  /**
   * Persists all dirty cached docs immediately and cancels debounce timers.
   */
  async flush(): Promise<void> {
    for (const [docId, entry] of this.cache.entries()) {
      if (entry.saveTimer !== undefined) {
        this.clock.clearTimeout(entry.saveTimer);
        entry.saveTimer = undefined;
      }
      await this.persistEntry(docId, entry);
    }
  }

  /**
   * Flushes pending writes, unsubscribes all listeners, and clears the cache.
   */
  async close(): Promise<void> {
    await this.flush();
    for (const entry of this.cache.values()) {
      entry.unsubscribe();
    }
    this.cache.clear();
  }
}
