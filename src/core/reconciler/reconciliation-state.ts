/**
 * ReconciliationState manages the mapping between CRDT NodeIDs and 
 * local file system paths. It also caches file hashes to avoid redundant writes.
 */
export class ReconciliationState {
    /**
     * Bidirectional mapping for NodeID <-> Path
     */
    private pathToId: Map<string, string> = new Map();
    private idToPath: Map<string, string> = new Map();
    private hashToIds: Map<string, Set<string>> = new Map();

    /**
     * File metadata cache (mtime, size, hash) to skip redundant disk reads.
     */
    private fileCache: Map<string, { mtime: number, size: number, hash: string }> = new Map();

    /**
     * Tracking for nodes currently in an error state (e.g. permission denied, disk full).
     */
    private inError: Set<string> = new Set();

    constructor() {}

    // --- Path/ID Mapping ---

    /**
     * Maps a NodeID to a specific file system path.
     */
    public setMapping(nodeId: string, path: string): void {
        this.pathToId.set(path, nodeId);
        this.idToPath.set(nodeId, path);
        
        // Update hash to IDs mapping if we have a hash for this path
        const meta = this.fileCache.get(path);
        if (meta) {
            this.trackHash(meta.hash, nodeId);
        }
    }

    /**
     * Removes the mapping associated with a file system path.
     */
    public deleteByPath(path: string) {
        const id = this.pathToId.get(path);
        if (id) {
            this.pathToId.delete(path);
            this.idToPath.delete(id);
        }
    }

    /**
     * Removes the mapping associated with a NodeID.
     */
    public deleteById(nodeId: string) {
        const path = this.idToPath.get(nodeId);
        if (path) {
            this.idToPath.delete(nodeId);
            this.pathToId.delete(path);
        }
    }

    /**
     * Retrieves the current mapping of NodeID to Path.
     */
    public getPath(nodeId: string): string | undefined {
        return this.idToPath.get(nodeId);
    }

    /**
     * Retrieves the NodeID currently mapped to a path.
     */
    public getIdByPath(path: string): string | undefined {
        return this.pathToId.get(path);
    }

    public getAllPaths(): string[] {
        return Array.from(this.pathToId.keys());
    }

    public clearMappings() {
        this.pathToId.clear();
        this.idToPath.clear();
    }

    // --- File Cache ---

    public getCachedMetadata(path: string) {
        return this.fileCache.get(path);
    }

    public setCachedMetadata(path: string, meta: { mtime: number, size: number, hash: string }) {
        this.fileCache.set(path, meta);
        const nodeId = this.pathToId.get(path);
        if (nodeId) {
            this.trackHash(meta.hash, nodeId);
        }
    }

    public getNodesByHash(hash: string): string[] {
        return Array.from(this.hashToIds.get(hash) || []);
    }

    private trackHash(hash: string, nodeId: string) {
        if (!this.hashToIds.has(hash)) {
            this.hashToIds.set(hash, new Set());
        }
        this.hashToIds.get(hash)!.add(nodeId);
    }

    public deleteCachedMetadata(path: string) {
        const meta = this.fileCache.get(path);
        if (meta) {
            const nodeId = this.pathToId.get(path);
            if (nodeId) {
                this.hashToIds.get(meta.hash)?.delete(nodeId);
            }
        }
        this.fileCache.delete(path);
    }

    // --- Error Tracking ---

    public markError(nodeId: string) {
        this.inError.add(nodeId);
    }

    public clearError(nodeId: string) {
        this.inError.delete(nodeId);
    }

    public isErrored(nodeId: string): boolean {
        return this.inError.has(nodeId);
    }
}
