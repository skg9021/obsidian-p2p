import { sha256 } from '@noble/hashes/sha256';
import { Clock, LocalStore } from '../ports';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  t: number;
  level: LogLevel;
  msg: string;
  data?: Record<string, unknown>;
}

export interface LogBufferOptions {
  maxEntries?: number;
  flushIntervalMs?: number;
  clock?: Clock;
}

export interface ExportedDiagnostics {
  exportedAt: number;
  redacted: boolean;
  entryCount: number;
  metadata?: Record<string, unknown>;
  entries: LogEntry[];
}

export type SyncWarningKind =
  | 'missing-member-log'
  | 'invalid-member-log'
  | 'missing-update'
  | 'overwritten-update'
  | 'ignored-manifest'
  | 'divergence'
  | 'storage-quota';

export interface SyncWarning {
  id: string;
  kind: SyncWarningKind;
  message: string;
  helpPath?: string;
  key?: string;
  detectedAt: number;
}

export type QuarantineDisplayReason =
  | 'unknown-device'
  | 'removed'
  | 'foreign-peer'
  | 'bad-signature'
  | 'no-key';

export interface QuarantineDisplayEntry {
  key: string;
  deviceId: string;
  seq: number;
  reason: QuarantineDisplayReason;
  firstSeenAt: number;
}

export type SyncHaltedReason = 'removed' | 'auth-denied';

export interface BackupStorageUsage {
  bytes: number;
  quotaBytes: number;
  at: number;
  truncated?: boolean;
}

export interface BackupStatus {
  lastConfirmedUploadAt: number | null;
  pending: number;
  oldestPendingAt: number | null;
  lastPollAt: number | null;
  lastError: string | null;
  readOnlyReason?: string;
  syncHaltedReason?: SyncHaltedReason;
  storage?: BackupStorageUsage | null;
  lastOwnerSnapshotAt?: number | null;
  quarantineCount?: number;
}

export type BackupStatusListener = (status: BackupStatus) => void;

export const MAX_LOG_ENTRIES = 5000;
export const DEFAULT_FLUSH_INTERVAL_MS = 30_000;
export const LOG_BUFFER_STORE_KEY = 'ring-buffer';

export const REDACTED_KEYS: ReadonlySet<string> = new Set([
  'path',
  'name',
  'text',
  'displayName',
  'deviceName',
  'secretAccessKey',
  'accessKeyId',
  'token',
]);
const textEncoder = new TextEncoder();

const defaultClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Returns the first 8 lowercase hex characters of SHA-256(utf8(value)).
 */
export function redactHash8(value: string): string {
  const digest = sha256(textEncoder.encode(value));
  let hex = '';
  for (let i = 0; i < 4; i++) {
    hex += digest[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Recursively clones a value for JSON export, replacing any property listed in
 * `REDACTED_KEYS` (`path`, `name`, `text`, `displayName`, `deviceName`,
 * `secretAccessKey`, `accessKeyId`, `token`) with an 8-hex-character SHA-256
 * prefix when `redact` is enabled.
 */
export function sanitizeDiagnosticValue(
  value: unknown,
  redact: boolean,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (value instanceof Uint8Array) {
    return `<Uint8Array(${value.byteLength})>`;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (value instanceof Error) {
    return {
      errorType: value.name,
      message: value.message,
    };
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeDiagnosticValue(item, redact, seen));
    }

    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (redact && REDACTED_KEYS.has(key)) {
        if (val === null || val === undefined) {
          out[key] = val;
        } else if (typeof val === 'string') {
          out[key] = redactHash8(val);
        } else if (typeof val === 'object') {
          out[key] = redactHash8(safeStringify(val));
        } else {
          out[key] = redactHash8(String(val));
        }
      } else {
        out[key] = sanitizeDiagnosticValue(val, redact, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * In-memory ring buffer of the last 5,000 log entries, with periodic flush to
 * `LocalStore('logs')` and redacted JSON export.
 */
export class LogBuffer {
  public readonly maxEntries: number;
  private readonly flushIntervalMs: number;
  private readonly clock: Clock;

  private readonly ring: Array<LogEntry | undefined>;
  private head = 0;
  private count = 0;
  private generation = 0;
  private flushedGeneration = 0;

  private flushTimer: unknown = null;
  private flushing = false;

  constructor(opts: LogBufferOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? MAX_LOG_ENTRIES));
    this.flushIntervalMs = Math.max(1, Math.floor(opts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS));
    this.clock = opts.clock ?? defaultClock;
    this.ring = new Array<LogEntry | undefined>(this.maxEntries);
  }

  get size(): number {
    return this.count;
  }

  append(entry: Omit<LogEntry, 't'> & { t?: number }): void {
    const record: LogEntry = {
      t: entry.t ?? this.clock.now(),
      level: entry.level,
      msg: entry.msg,
      ...(entry.data !== undefined ? { data: entry.data } : {}),
    };

    if (this.count < this.maxEntries) {
      this.ring[(this.head + this.count) % this.maxEntries] = record;
      this.count += 1;
    } else {
      this.ring[this.head] = record;
      this.head = (this.head + 1) % this.maxEntries;
    }
    this.generation += 1;
  }

  entries(): LogEntry[] {
    const out: LogEntry[] = new Array(this.count);
    for (let i = 0; i < this.count; i++) {
      out[i] = this.ring[(this.head + i) % this.maxEntries] as LogEntry;
    }
    return out;
  }

  clear(): void {
    this.ring.fill(undefined);
    this.head = 0;
    this.count = 0;
    this.generation += 1;
  }

  async flush(localStore: LocalStore): Promise<void> {
    const targetGeneration = this.generation;
    await localStore.put<LogEntry[]>('logs', LOG_BUFFER_STORE_KEY, this.entries());
    if (targetGeneration > this.flushedGeneration) {
      this.flushedGeneration = targetGeneration;
    }
  }

  async load(localStore: LocalStore): Promise<void> {
    const saved = await localStore.get<LogEntry[]>('logs', LOG_BUFFER_STORE_KEY);
    if (!Array.isArray(saved)) {
      return;
    }
    const existing = this.entries();
    this.clear();
    for (const entry of saved) {
      if (entry && typeof entry.msg === 'string' && typeof entry.level === 'string') {
        this.append(entry);
      }
    }
    for (const entry of existing) {
      this.append(entry);
    }
    if (existing.length === 0) {
      this.flushedGeneration = this.generation;
    }
  }

  startFlush(localStore: LocalStore): void {
    this.stopFlush();
    this.flushing = true;
    this.scheduleNextFlush(localStore);
  }

  stopFlush(): void {
    this.flushing = false;
    if (this.flushTimer !== null) {
      this.clock.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private scheduleNextFlush(localStore: LocalStore): void {
    if (!this.flushing) {
      return;
    }
    this.flushTimer = this.clock.setTimeout(() => {
      this.flushTimer = null;
      if (!this.flushing) {
        return;
      }
      if (this.generation !== this.flushedGeneration) {
        void this.flush(localStore).catch(() => undefined);
      }
      this.scheduleNextFlush(localStore);
    }, this.flushIntervalMs);
  }

  export(redact = true, metadata?: Record<string, unknown>): string {
    const rawEntries = this.entries();
    const exportedEntries: LogEntry[] = rawEntries.map((entry) => ({
      t: entry.t,
      level: entry.level,
      msg: entry.msg,
      ...(entry.data !== undefined
        ? {
            data: sanitizeDiagnosticValue(entry.data, redact) as Record<string, unknown>,
          }
        : {}),
    }));

    const payload: ExportedDiagnostics = {
      exportedAt: this.clock.now(),
      redacted: redact,
      entryCount: exportedEntries.length,
      ...(metadata !== undefined
        ? {
            metadata: sanitizeDiagnosticValue(metadata, redact) as Record<string, unknown>,
          }
        : {}),
      entries: exportedEntries,
    };

    return JSON.stringify(payload, null, 2);
  }
}

function cloneBackupStatus(status: BackupStatus): BackupStatus {
  return status.storage
    ? { ...status, storage: { ...status.storage } }
    : { ...status };
}

export function createInitialBackupStatus(
  overrides: Partial<BackupStatus> = {},
): BackupStatus {
  return cloneBackupStatus({
    lastConfirmedUploadAt: null,
    pending: 0,
    oldestPendingAt: null,
    lastPollAt: null,
    lastError: null,
    storage: null,
    lastOwnerSnapshotAt: null,
    quarantineCount: 0,
    ...overrides,
  });
}

/**
 * Observable backup status consumed by the status bar and Sync tab.
 * Implements the Svelte-compatible `subscribe(fn)` contract (emits current
 * snapshot immediately and returns an unsubscribe callback).
 */
export class BackupStatusObservable {
  private status: BackupStatus;
  private readonly listeners = new Set<BackupStatusListener>();

  constructor(initial?: Partial<BackupStatus>) {
    this.status = createInitialBackupStatus(initial);
  }

  get(): BackupStatus {
    return cloneBackupStatus(this.status);
  }

  set(next: BackupStatus): void {
    this.status = cloneBackupStatus(next);
    this.emit();
  }

  update(patch: Partial<BackupStatus>): void {
    this.status = cloneBackupStatus({ ...this.status, ...patch });
    if (patch.readOnlyReason === undefined && 'readOnlyReason' in patch) {
      delete this.status.readOnlyReason;
    }
    if (patch.syncHaltedReason === undefined && 'syncHaltedReason' in patch) {
      delete this.status.syncHaltedReason;
    }
    this.emit();
  }

  subscribe(listener: BackupStatusListener): () => void {
    this.listeners.add(listener);
    listener(this.get());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snapshot = this.get();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
