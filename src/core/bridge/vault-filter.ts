const DIAGNOSTICS_EXPORT_RE = /^p2p-diagnostics-.*\.json$/;

/**
 * VaultFilter determines if a specific file path should be included in
 * synchronization. Excludes internal Obsidian folders, OS metadata files, and
 * diagnostics export files (`p2p-diagnostics-*.json`).
 */
export class VaultFilter {
  private readonly ignoredPrefixes: string[] = [
    '.obsidian',
    '.trash',
    '.git',
    '.DS_Store',
    'desktop.ini',
  ];

  private readonly scopePrefix: string = '';

  constructor(scopePrefix?: string) {
    if (scopePrefix) {
      this.scopePrefix = scopePrefix.endsWith('/') ? scopePrefix : `${scopePrefix}/`;
    }
  }

  /**
   * Returns true if the path should be synchronized.
   */
  public isSyncable(path: string): boolean {
    const normalized = path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (normalized.length === 0) {
      return false;
    }

    const isInternal = this.ignoredPrefixes.some(
      (prefix) =>
        normalized === prefix ||
        normalized.startsWith(`${prefix}/`) ||
        normalized.includes(`/${prefix}`),
    );
    if (isInternal) {
      return false;
    }

    const lastSlash = normalized.lastIndexOf('/');
    const baseName = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
    if (DIAGNOSTICS_EXPORT_RE.test(baseName)) {
      return false;
    }

    if (this.scopePrefix && !normalized.startsWith(this.scopePrefix)) {
      return false;
    }

    return true;
  }

  /**
   * Strips the scope prefix from a path to get the relative logical path.
   */
  public toLogicalPath(path: string): string {
    if (this.scopePrefix && path.startsWith(this.scopePrefix)) {
      return path.substring(this.scopePrefix.length);
    }
    return path;
  }

  /**
   * Prepends the scope prefix to a logical path to get the physical path.
   */
  public toPhysicalPath(logicalPath: string): string {
    return this.scopePrefix + logicalPath;
  }
}
