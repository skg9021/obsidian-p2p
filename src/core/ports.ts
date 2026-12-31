export type StoreName = 'notes' | 'bases' | 'outbox' | 'meta' | 'logs';

export type ObjectStoreOp = 'put' | 'get' | 'list' | 'head' | 'meta' | 'delete';

export class ObjectStoreError extends Error {
  constructor(
    public readonly op: ObjectStoreOp,
    public readonly status: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'ObjectStoreError';
  }
}

export interface ObjectEntry {
  key: string;
  size: number;
  lastModified: number;
}

export interface BucketMetadata {
  versioning: 'enabled' | 'suspended' | 'disabled' | 'unknown';
  lifecycle: 'configured' | 'none' | 'unknown';
  hiddenVersionDays: number | null;
}

/**
 * Bucket storage port.
 */
export interface ObjectStore {
  put(
    key: string,
    body: Uint8Array,
    opts?: { ifNoneMatch?: boolean },
  ): Promise<'created' | 'exists'>;
  get(key: string): Promise<Uint8Array | null>;
  list(
    prefix: string,
    opts?: { startAfter?: string; delimiter?: string; max?: number },
  ): Promise<{ entries: ObjectEntry[]; prefixes: string[]; truncated: boolean }>;
  head(key: string): Promise<boolean>;
  delete(
    keys: string[],
  ): Promise<{ deleted: string[]; failed: Array<{ key: string; status?: number }> }>;
  getBucketMetadata(prefix?: string): Promise<BucketMetadata>;
}

export interface LocalStore {
  get<T>(store: StoreName, key: string): Promise<T | undefined>;
  put<T>(store: StoreName, key: string, value: T): Promise<void>;
  delete(store: StoreName, key: string): Promise<void>;
  deleteMany(store: StoreName, keys: string[]): Promise<void>;
  keys(store: StoreName): Promise<string[]>;
  entries<T>(store: StoreName): Promise<Array<[string, T]>>;
}

export interface DiskPort {
  read(path: string): Promise<Uint8Array | null>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  stat(path: string): Promise<{ mtime: number; size: number } | null>;
  list(): Promise<Array<{ path: string; mtime: number; size: number }>>;
}

export interface SecureStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  delete(key: string): void;
}

export interface PlatformEnv {
  isOnline(): boolean;
  isWifiOrDesktop(): boolean;
}

export interface EditorPort {
  ignoreNext(path: string): void;
  isEditorOpen(path: string): boolean;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface Random {
  bytes(n: number): Uint8Array;
}

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}
