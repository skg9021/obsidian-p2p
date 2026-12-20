import {
  BucketMetadata,
  ObjectStore,
  ObjectStoreError,
  ObjectStoreOp,
} from '../ports';

interface StoredObject {
  body: Uint8Array;
  visibleAt: number;
}

interface PendingFault {
  remaining: number;
  status: number | undefined;
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWithSeed<T>(items: T[], seed: number): T[] {
  const result = items.slice();
  const nextRand = mulberry32(seed);
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = result[i];
    result[i] = result[j];
    result[j] = tmp;
  }
  return result;
}

export interface InMemoryObjectStoreOptions {
  now?: () => number;
  metadata?: Partial<BucketMetadata>;
}

/**
 * Map-backed in-memory ObjectStore for Node tests and the simulation harness.
 * Supports lexicographic listing (`startAfter`, `delimiter`, `max`),
 * `ifNoneMatch` create-only puts, configurable bucket metadata, and fault
 * injection hooks. Intentionally has no `delete` method.
 */
export class InMemoryObjectStore implements ObjectStore {
  private readonly objects = new Map<string, StoredObject>();
  private readonly now: () => number;
  private metadata: BucketMetadata;

  private readonly pendingFaults = new Map<ObjectStoreOp, PendingFault>();
  private visibilityDelayMs = 0;
  private duplicateListResults = false;
  private reorderListSeed: number | null = null;
  private reorderCallCount = 0;

  constructor(options?: InMemoryObjectStoreOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.metadata = {
      versioning: options?.metadata?.versioning ?? 'enabled',
      lifecycle: options?.metadata?.lifecycle ?? 'none',
    };
  }

  /** Inject failures for the next `n` calls to `op`. */
  failNext(op: ObjectStoreOp, n = 1, status: number | undefined = 503): void {
    if (n <= 0) {
      this.pendingFaults.delete(op);
      return;
    }
    this.pendingFaults.set(op, { remaining: n, status });
  }

  /** Delay visibility of newly written objects by `ms` milliseconds. */
  delayVisibility(ms: number): void {
    this.visibilityDelayMs = Math.max(0, ms);
  }

  /** When enabled, duplicate returned keys in `list()` results. */
  setDuplicateListResults(enabled: boolean): void {
    this.duplicateListResults = enabled;
  }

  /**
   * When set to a non-null seed, deterministically reorder `list()` key results.
   * Pass `null` to restore canonical lexicographic order.
   */
  setReorderListResults(seed: number | null): void {
    this.reorderListSeed = seed;
    this.reorderCallCount = 0;
  }

  /** Update the metadata returned by `getBucketMetadata()`. */
  setBucketMetadata(metadata: Partial<BucketMetadata>): void {
    this.metadata = { ...this.metadata, ...metadata };
  }

  private consumeFault(op: ObjectStoreOp): void {
    const fault = this.pendingFaults.get(op);
    if (!fault || fault.remaining <= 0) return;
    fault.remaining -= 1;
    if (fault.remaining <= 0) {
      this.pendingFaults.delete(op);
    }
    throw new ObjectStoreError(op, fault.status, `Injected fault on ${op}`);
  }

  private isVisible(entry: StoredObject): boolean {
    return entry.visibleAt <= this.now();
  }

  async put(
    key: string,
    body: Uint8Array,
    opts?: { ifNoneMatch?: boolean },
  ): Promise<'created' | 'exists'> {
    this.consumeFault('put');

    if (opts?.ifNoneMatch && this.objects.has(key)) {
      return 'exists';
    }

    this.objects.set(key, {
      body: new Uint8Array(body),
      visibleAt: this.now() + this.visibilityDelayMs,
    });
    return 'created';
  }

  async get(key: string): Promise<Uint8Array | null> {
    this.consumeFault('get');

    const entry = this.objects.get(key);
    if (!entry || !this.isVisible(entry)) {
      return null;
    }
    return new Uint8Array(entry.body);
  }

  async head(key: string): Promise<boolean> {
    this.consumeFault('head');

    const entry = this.objects.get(key);
    return entry !== undefined && this.isVisible(entry);
  }

  async list(
    prefix: string,
    opts?: { startAfter?: string; delimiter?: string; max?: number },
  ): Promise<{ keys: string[]; prefixes: string[]; truncated: boolean }> {
    this.consumeFault('list');

    const startAfter = opts?.startAfter;
    const delimiter = opts?.delimiter;
    const max = opts?.max;

    const matchingKeys: string[] = [];
    for (const [key, entry] of this.objects.entries()) {
      if (!this.isVisible(entry)) continue;
      if (!key.startsWith(prefix)) continue;
      if (startAfter !== undefined && key <= startAfter) continue;
      matchingKeys.push(key);
    }
    matchingKeys.sort(compareLex);

    type ListItem = { kind: 'key' | 'prefix'; value: string };
    const items: ListItem[] = [];
    const seenPrefixes = new Set<string>();

    for (const key of matchingKeys) {
      if (delimiter && delimiter.length > 0) {
        const rest = key.slice(prefix.length);
        const delimIdx = rest.indexOf(delimiter);
        if (delimIdx !== -1) {
          const commonPrefix = prefix + rest.slice(0, delimIdx + delimiter.length);
          if (startAfter !== undefined && commonPrefix <= startAfter) {
            continue;
          }
          if (!seenPrefixes.has(commonPrefix)) {
            seenPrefixes.add(commonPrefix);
            items.push({ kind: 'prefix', value: commonPrefix });
          }
          continue;
        }
      }
      items.push({ kind: 'key', value: key });
    }

    items.sort((a, b) => compareLex(a.value, b.value));

    const limit = max !== undefined ? Math.max(0, max) : items.length;
    const truncated = max !== undefined && items.length > limit;
    const sliced = items.slice(0, limit);

    let keys = sliced.filter((item) => item.kind === 'key').map((item) => item.value);
    const prefixes = sliced
      .filter((item) => item.kind === 'prefix')
      .map((item) => item.value);

    if (this.duplicateListResults && keys.length > 0) {
      keys = [...keys, ...keys];
    }

    if (this.reorderListSeed !== null && keys.length > 1) {
      const seed = (this.reorderListSeed + this.reorderCallCount++) >>> 0;
      keys = shuffleWithSeed(keys, seed);
    }

    return { keys, prefixes, truncated };
  }

  async getBucketMetadata(): Promise<BucketMetadata> {
    this.consumeFault('meta');
    return { ...this.metadata };
  }
}
