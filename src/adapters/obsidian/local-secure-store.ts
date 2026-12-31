import type { App } from 'obsidian';
import type { SecureStore } from '../../core/ports';

export const DEVICE_KEY_PREFIX = 'p2p-device-key-';

export function deviceKeyStorageKey(vaultId: string): string {
  return vaultId.startsWith(DEVICE_KEY_PREFIX)
    ? vaultId
    : `${DEVICE_KEY_PREFIX}${vaultId}`;
}

/**
 * Obsidian SecureStore backed by `app.loadLocalStorage` / `app.saveLocalStorage`,
 * scoped under `p2p-device-key-<vaultId>` so device keys remain outside the
 * vault folder and `data.json`.
 */
export class LocalSecureStore implements SecureStore {
  constructor(
    private readonly app: Pick<App, 'loadLocalStorage' | 'saveLocalStorage'>,
    private readonly vaultId?: string,
  ) {}

  private resolveKey(key: string): string {
    if (key.startsWith(DEVICE_KEY_PREFIX)) {
      return key;
    }
    if (this.vaultId) {
      if (!key || key === this.vaultId) {
        return `${DEVICE_KEY_PREFIX}${this.vaultId}`;
      }
      return `${DEVICE_KEY_PREFIX}${this.vaultId}-${key}`;
    }
    return `${DEVICE_KEY_PREFIX}${key}`;
  }

  get(key: string): string | null {
    const value: unknown = this.app.loadLocalStorage(this.resolveKey(key));
    return typeof value === 'string' ? value : null;
  }

  set(key: string, value: string): void {
    this.app.saveLocalStorage(this.resolveKey(key), value);
  }

  delete(key: string): void {
    this.app.saveLocalStorage(this.resolveKey(key), null);
  }
}
