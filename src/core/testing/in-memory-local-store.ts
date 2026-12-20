import { LocalStore, StoreName } from '../ports';

const STORE_NAMES: readonly StoreName[] = ['notes', 'bases', 'outbox', 'meta', 'logs'];

function cloneValue<T>(value: T): T {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value) as unknown as T;
  }
  return value;
}

/**
 * In-memory `LocalStore` test double supporting all 5 R1 stores.
 */
export class InMemoryLocalStore implements LocalStore {
  private readonly stores = new Map<StoreName, Map<string, unknown>>();

  constructor() {
    for (const name of STORE_NAMES) {
      this.stores.set(name, new Map());
    }
  }

  private getStore(store: StoreName): Map<string, unknown> {
    const map = this.stores.get(store);
    if (!map) {
      throw new Error(`Unknown store: ${store}`);
    }
    return map;
  }

  async get<T>(store: StoreName, key: string): Promise<T | undefined> {
    const value = this.getStore(store).get(key);
    if (value === undefined) {
      return undefined;
    }
    return cloneValue(value as T);
  }

  async put<T>(store: StoreName, key: string, value: T): Promise<void> {
    this.getStore(store).set(key, cloneValue(value));
  }

  async delete(store: StoreName, key: string): Promise<void> {
    this.getStore(store).delete(key);
  }

  async deleteMany(store: StoreName, keys: string[]): Promise<void> {
    const map = this.getStore(store);
    for (const key of keys) {
      map.delete(key);
    }
  }

  async keys(store: StoreName): Promise<string[]> {
    return Array.from(this.getStore(store).keys());
  }

  async entries<T>(store: StoreName): Promise<Array<[string, T]>> {
    const out: Array<[string, T]> = [];
    for (const [k, v] of this.getStore(store).entries()) {
      out.push([k, cloneValue(v as T)]);
    }
    return out;
  }

  clear(store?: StoreName): void {
    if (store) {
      this.getStore(store).clear();
      return;
    }
    for (const map of this.stores.values()) {
      map.clear();
    }
  }
}
