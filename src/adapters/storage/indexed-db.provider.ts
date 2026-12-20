import type { LocalStore, StoreName } from '../../core/ports';
import { logger } from '../../utils/logger';

const STORE_NAMES: readonly StoreName[] = ['notes', 'bases', 'outbox', 'meta', 'logs'];
const DB_VERSION = 1;

/**
 * IndexedDB-backed `LocalStore` for R1 (`p2p-sync-<vaultId>`, v1).
 * Owns the 5 stores: `notes`, `bases`, `outbox`, `meta`, `logs`.
 */
export class IndexedDBLocalStore implements LocalStore {
  private db: IDBDatabase | null = null;
  private initPromise: Promise<IDBDatabase> | null = null;
  public readonly dbName: string;

  constructor(vaultId: string) {
    const scope = vaultId && vaultId.length > 0 ? vaultId : 'default';
    this.dbName = `p2p-sync-${scope}`;
  }

  async initialize(): Promise<void> {
    await this.ensureReady();
  }

  private ensureReady(): Promise<IDBDatabase> {
    if (this.db) {
      return Promise.resolve(this.db);
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.dbName, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        for (const name of STORE_NAMES) {
          if (!db.objectStoreNames.contains(name)) {
            db.createObjectStore(name);
            logger.debug('[Storage:IDB] Created store', { dbName: this.dbName, store: name });
          }
        }
      };

      request.onsuccess = () => {
        this.db = request.result;
        logger.info('[Storage:IDB] Opened database', { dbName: this.dbName, version: DB_VERSION });
        resolve(this.db);
      };

      request.onerror = () => {
        const err = request.error ?? new Error(`Failed to open IndexedDB ${this.dbName}`);
        logger.error('[Storage:IDB] Failed to open IndexedDB', { error: err.message });
        this.initPromise = null;
        reject(err);
      };
    });

    return this.initPromise;
  }

  async get<T>(store: StoreName, key: string): Promise<T | undefined> {
    const db = await this.ensureReady();
    return new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error ?? new Error(`IDB get failed on ${store}/${key}`));
    });
  }

  async put<T>(store: StoreName, key: string, value: T): Promise<void> {
    const db = await this.ensureReady();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error(`IDB put failed on ${store}/${key}`));
    });
  }

  async delete(store: StoreName, key: string): Promise<void> {
    const db = await this.ensureReady();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error(`IDB delete failed on ${store}/${key}`));
    });
  }

  async deleteMany(store: StoreName, keys: string[]): Promise<void> {
    if (keys.length === 0) {
      return;
    }
    const db = await this.ensureReady();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      const os = tx.objectStore(store);
      for (const key of keys) {
        os.delete(key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error(`IDB deleteMany failed on ${store}`));
    });
  }

  async keys(store: StoreName): Promise<string[]> {
    const db = await this.ensureReady();
    return new Promise<string[]>((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).getAllKeys();
      req.onsuccess = () => {
        const result = (req.result ?? []).map((k) => String(k));
        resolve(result);
      };
      req.onerror = () => reject(req.error ?? new Error(`IDB keys failed on ${store}`));
    });
  }

  async entries<T>(store: StoreName): Promise<Array<[string, T]>> {
    const db = await this.ensureReady();
    return new Promise<Array<[string, T]>>((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).openCursor();
      const results: Array<[string, T]> = [];

      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          results.push([String(cursor.key), cursor.value as T]);
          cursor.continue();
        } else {
          resolve(results);
        }
      };
      req.onerror = () => reject(req.error ?? new Error(`IDB entries failed on ${store}`));
    });
  }

  async clear(): Promise<void> {
    const db = await this.ensureReady();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction([...STORE_NAMES], 'readwrite');
      for (const name of STORE_NAMES) {
        tx.objectStore(name).clear();
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IDB clear failed'));
    });
  }

  destroy(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
      this.initPromise = null;
    }
  }
}
