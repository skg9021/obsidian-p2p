/**
 * ReconciliationState manages the mapping between CRDT NodeIDs and 
 * local file system paths. It also caches file hashes to avoid redundant writes.
 */
import { logger } from '../../utils/logger';
import { IMappingStorage } from '../interfaces/storage';

export class ReconciliationState {
    /**
     * Bidirectional mapping for NodeID <-> Path.
     * Used for fast lookups during reconciliation.
     */
    private pathToId: Map<string, string> = new Map();
    private idToPath: Map<string, string> = new Map();

    /**
     * Cache for local file metadata (mtime, size, hash).
     * Used to detect local changes without full content reads.
     */
    private fileCache: Map<string, { mtime: number, size: number, hash: string }> = new Map();

    /**
     * Maps a content hash to one or more NodeIDs.
     * Used for cross-peer deduplication (semantic conflict resolution).
     */
    private hashToIds: Map<string, Set<string>> = new Map();

    /**
     * Reverse mapping from NodeID to content hash.
     */
    private idToHash: Map<string, string> = new Map();

    /**
     * Tracking for nodes currently in an error state (e.g. permission denied, disk full).
     */
    private inError: Set<string> = new Set();

    constructor(private mappingStorage?: IMappingStorage) {}

    /**
     * Initializes the state by loading all persisted mappings from IndexedDB.
     */
    public async initialize(): Promise<void> {
        if (!this.mappingStorage) return;
        const mappings = await this.mappingStorage.getAllMappings();
        for (const [path, nodeId] of mappings) {
            this.pathToId.set(path, nodeId);
            this.idToPath.set(nodeId, path);
        }
    }

    // --- Path/ID Mapping ---

    /**
     * Maps a NodeID to a specific file system path.
     */
    public setMapping(nodeId: string, path: string): void {
        this.pathToId.set(path, nodeId);
        this.idToPath.set(nodeId, path);
        
        // Persist mapping
        if (this.mappingStorage) {
            this.mappingStorage.putMapping(path, nodeId).catch(err => {
                logger.error(`[ReconciliationState] Failed to persist mapping: ${path} -> ${nodeId}`, err);
            });
        }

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
            if (this.mappingStorage) this.mappingStorage.deleteMapping(path).catch(() => {});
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
     * Returns the file path associated with a NodeID.
     * 
     * @param nodeId The Loro tree node ID.
     */
    public getPath(nodeId: string): string | undefined {
        return this.idToPath.get(nodeId);
    }

    /**
     * Returns the NodeID associated with a file path.
     * 
     * @param path The file system path.
     */
    public getIdByPath(path: string): string | undefined {
        return this.pathToId.get(path);
    }

    public getAllPaths(): string[] {
        return Array.from(this.pathToId.keys());
    }

    /**
     * Returns all NodeIDs currently managed in the mapping state.
     */
    public getAllMappedIds(): string[] {
        return Array.from(this.idToPath.keys());
    }

    // --- File Cache ---

    /**
     * Retrieves cached metadata for a path.
     * 
     * @param path The file system path.
     */
    public getCachedMetadata(path: string) {
        return this.fileCache.get(path);
    }

    /**
     * Caches local file metadata for a path.
     * 
     * @param path The file system path.
     * @param meta Metadata including mtime, size, and hash.
     */
    public setCachedMetadata(path: string, meta: { mtime: number, size: number, hash: string }, nodeId?: string): void {
        this.fileCache.set(path, meta);
        const resolvedNodeId = nodeId || this.pathToId.get(path);
        if (resolvedNodeId) {
            this.trackHash(meta.hash, resolvedNodeId);
        }
    }

    /**
     * Returns all NodeIDs associated with a specific content hash.
     * Used to identify duplicates across the vault.
     * 
     * @param hash The content SHA-256 hash.
     */
    public getNodesByHash(hash: string): string[] {
        const ids = this.hashToIds.get(hash);
        return ids ? Array.from(ids) : [];
    }

    /**
     * Returns the content hash associated with a NodeID.
     * 
     * @param nodeId The Loro tree node ID.
     */
    public getHash(nodeId: string): string | undefined {
        return this.idToHash.get(nodeId);
    }

    /**
     * Tracks that a specific NodeID currently holds content with the given hash.
     * 
     * @param hash The content SHA-256 hash.
     * @param nodeId The Loro tree node ID.
     */
    public trackHash(hash: string, nodeId: string): void {
        if (!this.hashToIds.has(hash)) {
            this.hashToIds.set(hash, new Set());
        }
        this.hashToIds.get(hash)!.add(nodeId);
        this.idToHash.set(nodeId, hash);
    }

    /**
     * Removes a NodeID from the hash tracking registry.
     * 
     * @param hash The content SHA-256 hash.
     * @param nodeId The Loro tree node ID.
     */
    public untrackHash(hash: string, nodeId: string): void {
        this.hashToIds.get(hash)?.delete(nodeId);
        if (this.idToHash.get(nodeId) === hash) {
            this.idToHash.delete(nodeId);
        }
    }

    /**
     * Removes cached metadata for a specific path.
     * 
     * @param path The file system path.
     */
    public deleteCachedMetadata(path: string): void {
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

    /**
     * Marks a NodeID as having a reconciliation error.
     * 
     * @param nodeId The Loro tree node ID.
     */
    public setError(nodeId: string): void {
        this.inError.add(nodeId);
    }

    /**
     * Clears the error state for a NodeID.
     * 
     * @param nodeId The Loro tree node ID.
     */
    public clearError(nodeId: string): void {
        this.inError.delete(nodeId);
    }

    /**
     * Checks if a NodeID is currently in an error state.
     * 
     * @param nodeId The Loro tree node ID.
     */
    public isError(nodeId: string): boolean {
        return this.inError.has(nodeId);
    }

    /**
     * Completely clears the in-memory reconciliation state.
     */
    public clear(): void {
        this.pathToId.clear();
        this.idToPath.clear();
        this.fileCache.clear();
        this.hashToIds.clear();
        this.idToHash.clear();
        this.inError.clear();
    }
}
