import {
  BucketMetadata,
  ObjectEntry,
  ObjectStore,
  ObjectStoreError,
  ObjectStoreOp,
} from '../ports';

interface StoredObject {
  body: Uint8Array;
  visibleAt: number;
  lastModified: number;
}

interface PendingFault {
  remaining: number;
  status: number | undefined;
}

const textEncoder = new TextEncoder();

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  const first = needle[0];
  const limit = haystack.length - needle.length;
  for (let i = 0; i <= limit; i++) {
    if (haystack[i] !== first) continue;
    let matched = true;
    for (let j = 1; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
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
 * Supports lexicographic listing (`startAfter`, `delimiter`, `max`) with
 * `ObjectEntry` metadata, `ifNoneMatch` create-only puts, versioned `delete`
 * hiding, configurable bucket metadata, fault injection hooks, a `rogue()`
 * view, and raw-byte `plaintextScan()`.
 */
export class InMemoryObjectStore implements ObjectStore {
  private readonly objects = new Map<string, StoredObject>();
  private readonly hiddenVersions = new Map<string, StoredObject[]>();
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
      hiddenVersionDays: options?.metadata?.hiddenVersionDays ?? null,
    };
  }

  /**
   * Inject failures for the next `n` calls to `op`. For `'delete'`, the next
   * call returns every requested key in `failed` instead of throwing.
   */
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

  /** When enabled, duplicate returned entries in `list()` results. */
  setDuplicateListResults(enabled: boolean): void {
    this.duplicateListResults = enabled;
  }

  /**
   * When set to a non-null seed, deterministically reorder `list()` entry results.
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

  /** Hide the current live version of `key`, retaining it for `simulateRestore`. */
  simulateHide(key: string): void {
    const existing = this.objects.get(key);
    if (!existing) return;
    this.pushHiddenVersion(key, existing);
    this.objects.delete(key);
  }

  /** Restore the most recently hidden or overwritten version of `key`, if any. */
  simulateRestore(key: string): void {
    const stack = this.hiddenVersions.get(key);
    if (!stack || stack.length === 0) return;
    const restored = stack.pop();
    if (!restored) return;
    if (stack.length === 0) {
      this.hiddenVersions.delete(key);
    }
    this.objects.set(key, {
      body: restored.body,
      lastModified: restored.lastModified,
      visibleAt: Math.min(restored.visibleAt, this.now()),
    });
  }

  /**
   * Overwrite `key` directly on the store (bypassing `ifNoneMatch`), retaining
   * any previous live version for `simulateRestore`.
   */
  simulateOverwrite(key: string, bytes: Uint8Array): void {
    const existing = this.objects.get(key);
    if (existing) {
      this.pushHiddenVersion(key, existing);
    }
    const now = this.now();
    this.objects.set(key, {
      body: new Uint8Array(bytes),
      visibleAt: now,
      lastModified: now,
    });
  }

  /**
   * Return an `ObjectStore` view backed by the same storage that ignores
   * `ifNoneMatch` on `put()`, simulating a rogue client holding bucket credentials.
   */
  rogue(): ObjectStore {
    return {
      put: (key, body) => this.put(key, body),
      get: (key) => this.get(key),
      list: (prefix, opts) => this.list(prefix, opts),
      head: (key) => this.head(key),
      delete: (keys) => this.delete(keys),
      getBucketMetadata: (prefix) => this.getBucketMetadata(prefix),
    };
  }

  /**
   * Scan the raw stored bytes of every live object for any UTF-8 string in
   * `strings`, throwing an `Error` naming the first key and string found.
   */
  plaintextScan(strings: string[]): void {
    const needles: Array<{ text: string; bytes: Uint8Array }> = [];
    for (const text of strings) {
      if (text.length === 0) continue;
      needles.push({ text, bytes: textEncoder.encode(text) });
    }
    if (needles.length === 0) return;

    const keys = Array.from(this.objects.keys()).sort(compareLex);
    for (const key of keys) {
      const stored = this.objects.get(key);
      if (!stored) continue;
      for (const needle of needles) {
        if (containsBytes(stored.body, needle.bytes)) {
          throw new Error(`Plaintext leak detected in "${key}": found "${needle.text}"`);
        }
      }
    }
  }

  private pushHiddenVersion(key: string, entry: StoredObject): void {
    let stack = this.hiddenVersions.get(key);
    if (!stack) {
      stack = [];
      this.hiddenVersions.set(key, stack);
    }
    stack.push(entry);
  }

  private takeFault(op: ObjectStoreOp): { status: number | undefined } | null {
    const fault = this.pendingFaults.get(op);
    if (!fault || fault.remaining <= 0) return null;
    fault.remaining -= 1;
    if (fault.remaining <= 0) {
      this.pendingFaults.delete(op);
    }
    return { status: fault.status };
  }

  private consumeFault(op: ObjectStoreOp): void {
    const fault = this.takeFault(op);
    if (fault) {
      throw new ObjectStoreError(op, fault.status, `Injected fault on ${op}`);
    }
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

    const existing = this.objects.get(key);
    if (opts?.ifNoneMatch && existing !== undefined) {
      return 'exists';
    }
    if (existing !== undefined && this.metadata.versioning === 'enabled') {
      this.pushHiddenVersion(key, existing);
    }

    const now = this.now();
    this.objects.set(key, {
      body: new Uint8Array(body),
      visibleAt: now + this.visibilityDelayMs,
      lastModified: now,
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
  ): Promise<{ entries: ObjectEntry[]; prefixes: string[]; truncated: boolean }> {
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

    let entries: ObjectEntry[] = sliced
      .filter((item) => item.kind === 'key')
      .map((item) => {
        const stored = this.objects.get(item.value);
        return {
          key: item.value,
          size: stored ? stored.body.byteLength : 0,
          lastModified: stored ? stored.lastModified : 0,
        };
      });
    const prefixes = sliced
      .filter((item) => item.kind === 'prefix')
      .map((item) => item.value);

    if (this.duplicateListResults && entries.length > 0) {
      entries = [...entries, ...entries.map((entry) => ({ ...entry }))];
    }

    if (this.reorderListSeed !== null && entries.length > 1) {
      const seed = (this.reorderListSeed + this.reorderCallCount++) >>> 0;
      entries = shuffleWithSeed(entries, seed);
    }

    return { entries, prefixes, truncated };
  }

  async delete(
    keys: string[],
  ): Promise<{ deleted: string[]; failed: Array<{ key: string; status?: number }> }> {
    const fault = this.takeFault('delete');
    if (fault) {
      return {
        deleted: [],
        failed: keys.map((key) =>
          fault.status !== undefined ? { key, status: fault.status } : { key },
        ),
      };
    }

    const versioned = this.metadata.versioning === 'enabled';
    for (const key of keys) {
      const existing = this.objects.get(key);
      if (existing) {
        if (versioned) {
          this.pushHiddenVersion(key, existing);
        }
        this.objects.delete(key);
      }
    }
    return { deleted: keys.slice(), failed: [] };
  }

  async getBucketMetadata(_prefix?: string): Promise<BucketMetadata> {
    this.consumeFault('meta');
    return { ...this.metadata };
  }
}
