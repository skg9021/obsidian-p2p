import type { App } from 'obsidian';
import type { SecureStore } from '../../core/ports';

/**
 * Obsidian SecureStore backed by `app.loadLocalStorage` / `app.saveLocalStorage`,
 * scoped under `p2p-<key>-<vaultId>` so secrets remain outside the vault folder
 * and `data.json`.
 */
export class LocalSecureStore implements SecureStore {
  constructor(
    private readonly app: Pick<App, 'loadLocalStorage' | 'saveLocalStorage'>,
    private readonly vaultId: string,
  ) {}

  private resolveKey(key: string): string {
    return `p2p-${key}-${this.vaultId}`;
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
