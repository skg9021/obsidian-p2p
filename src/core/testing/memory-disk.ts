import { Clock, DiskPort } from '../ports';

interface StoredFile {
  bytes: Uint8Array;
  mtime: number;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

/**
 * In-memory `DiskPort` test double with external-mutation helpers that bypass
 * any watcher notifications.
 */
export class MemoryDisk implements DiskPort {
  private readonly files = new Map<string, StoredFile>();
  private readonly dirs = new Set<string>();
  private readonly clock?: Clock;
  private tick = 1;

  constructor(clock?: Clock) {
    this.clock = clock;
  }

  private nextMtime(): number {
    if (this.clock) {
      return this.clock.now();
    }
    this.tick += 1;
    return this.tick;
  }

  private ensureParentDirs(path: string): void {
    const parts = path.split('/');
    let acc = '';
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      this.dirs.add(acc);
    }
  }

  async read(path: string): Promise<Uint8Array | null> {
    const key = normalizePath(path);
    const entry = this.files.get(key);
    if (!entry) {
      return null;
    }
    return new Uint8Array(entry.bytes);
  }

  async write(path: string, bytes: Uint8Array): Promise<void> {
    const key = normalizePath(path);
    this.ensureParentDirs(key);
    this.files.set(key, {
      bytes: new Uint8Array(bytes),
      mtime: this.nextMtime(),
    });
  }

  async remove(path: string): Promise<void> {
    const key = normalizePath(path);
    this.files.delete(key);
  }

  async rename(from: string, to: string): Promise<void> {
    const fromKey = normalizePath(from);
    const toKey = normalizePath(to);
    const entry = this.files.get(fromKey);
    if (!entry) {
      throw new Error(`File not found for rename: ${from}`);
    }
    this.files.delete(fromKey);
    this.ensureParentDirs(toKey);
    this.files.set(toKey, {
      bytes: new Uint8Array(entry.bytes),
      mtime: this.nextMtime(),
    });
  }

  async mkdir(path: string): Promise<void> {
    const key = normalizePath(path);
    if (key.length === 0) {
      return;
    }
    const parts = key.split('/');
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      this.dirs.add(acc);
    }
  }

  async stat(path: string): Promise<{ mtime: number; size: number } | null> {
    const key = normalizePath(path);
    const entry = this.files.get(key);
    if (!entry) {
      return null;
    }
    return { mtime: entry.mtime, size: entry.bytes.length };
  }

  async list(): Promise<Array<{ path: string; mtime: number; size: number }>> {
    const out: Array<{ path: string; mtime: number; size: number }> = [];
    for (const [path, entry] of this.files.entries()) {
      out.push({ path, mtime: entry.mtime, size: entry.bytes.length });
    }
    out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return out;
  }

  /**
   * Simulates an external tool (e.g. an agent or text editor while Obsidian is
   * closed) writing bytes to disk directly without notifying any watcher.
   */
  simulateExternalEdit(path: string, bytes: Uint8Array): void {
    const key = normalizePath(path);
    this.ensureParentDirs(key);
    this.files.set(key, {
      bytes: new Uint8Array(bytes),
      mtime: this.nextMtime(),
    });
  }

  /**
   * Simulates an external tool moving/renaming a file on disk without
   * notifying any watcher.
   */
  simulateExternalRename(from: string, to: string): void {
    const fromKey = normalizePath(from);
    const toKey = normalizePath(to);
    const entry = this.files.get(fromKey);
    if (!entry) {
      throw new Error(`File not found for external rename: ${from}`);
    }
    this.files.delete(fromKey);
    this.ensureParentDirs(toKey);
    this.files.set(toKey, {
      bytes: new Uint8Array(entry.bytes),
      mtime: this.nextMtime(),
    });
  }

  /**
   * Simulates an external tool deleting a file on disk without notifying any
   * watcher.
   */
  simulateExternalRemove(path: string): void {
    this.files.delete(normalizePath(path));
  }

  hasDir(path: string): boolean {
    return this.dirs.has(normalizePath(path));
  }
}
