/**
 * VaultFilter determines if a specific file path should be included in synchronization.
 * It handles exclusion rules for internal Obsidian folders and specific file extensions.
 */
export class VaultFilter {
    private ignoredPrefixes: string[] = [
        '.obsidian',
        '.trash',
        '.git',
        '.DS_Store',
        'desktop.ini'
    ];

    private scopePrefix: string = '';

    constructor(scopePrefix?: string) {
        if (scopePrefix) {
            this.scopePrefix = scopePrefix.endsWith('/') ? scopePrefix : scopePrefix + '/';
        }
    }

    /**
     * Returns true if the path should be synchronized.
     */
    public isSyncable(path: string): boolean {
        // 1. Basic path normalization
        const normalized = path.replace(/\\/g, '/');

        // 2. Check internal exclusions
        const isInternal = this.ignoredPrefixes.some(prefix => 
            normalized === prefix || normalized.startsWith(prefix + '/') || normalized.includes('/' + prefix)
        );
        if (isInternal) return false;

        // 3. Check folder scope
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
