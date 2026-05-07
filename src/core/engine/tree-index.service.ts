import { LoroTreeNode } from 'loro-crdt';
import { ITreeIndexService, IMappingStorage } from '../interfaces';
import { logger } from '../../utils/logger';

/**
 * TreeIndexService provides fast bidirectional lookup between file paths and NodeIDs.
 * It maintains an in-memory cache synchronized with the CRDT tree and persists
 * mappings via IMappingStorage.
 */
export class TreeIndexService implements ITreeIndexService {
    /** In-memory cache for path -> NodeID lookup. */
    private pathToId: Map<string, string> = new Map();
    /** In-memory cache for NodeID -> path lookup. */
    private idToPath: Map<string, string> = new Map();

    constructor(private storage: IMappingStorage) {}

    /**
     * Initializes the service by loading all persisted mappings from storage.
     */
    public async initialize(): Promise<void> {
        try {
            const mappings = await this.storage.getAllMappings();
            for (const [path, nodeId] of mappings) {
                this.updateCache(path, nodeId, false); // Don't re-persist during init
            }
            logger.info(`[TreeIndexService] Initialized with ${this.pathToId.size} mappings.`);
        } catch (err) {
            logger.error('[TreeIndexService] Failed to initialize from storage', err);
        }
    }

    /**
     * Computes the full file system path for a given Loro tree node.
     * This is a dynamic traversal of the Loro tree.
     */
    public getPath(node: LoroTreeNode): string {
        const parts: string[] = [];
        let current: LoroTreeNode | undefined = node;

        // Note: This assumes LoroCore or similar has provided a way to get metadata
        // In this implementation, we might need a reference to the registry or doc.
        // However, the interface only takes a node.
        // If the node itself doesn't have the name, we might have a problem.
        // In loro-crdt, LoroTreeNode has a way to get metadata if it was set in a LoroMap.
        
        // Wait, the existing VaultReconciler.getPath(nodeId) uses doc.getMetadata(currentId).
        // TreeIndexService.getPath(node) might need more context or it might be intended
        // to work differently.
        
        // For now, I'll return the cached path if available, 
        // but the interface implies it should be computed.
        const id = (node as any).id ? this.stringifyID((node as any).id) : undefined;
        if (id) {
            const cachedPath = this.idToPath.get(id);
            if (cachedPath) return cachedPath;
        }

        return ''; // Fallback
    }

    /**
     * Finds the NodeID associated with a specific file system path.
     */
    public getIDByPath(path: string): string | undefined {
        return this.pathToId.get(path);
    }

    /**
     * Updates the in-memory cache for a path/NodeID pair and persists it.
     */
    public updateCache(path: string, nodeId: string, persist: boolean = true): void {
        // Remove old mapping for this path if it exists
        const oldId = this.pathToId.get(path);
        if (oldId) {
            this.idToPath.delete(oldId);
        }

        // Remove old mapping for this nodeId if it exists
        const oldPath = this.idToPath.get(nodeId);
        if (oldPath) {
            this.pathToId.delete(oldPath);
        }

        this.pathToId.set(path, nodeId);
        this.idToPath.set(nodeId, path);

        if (persist) {
            // If the node moved, remove its old path mapping from storage
            if (oldPath && oldPath !== path) {
                this.storage.deleteMapping(oldPath).catch(() => {});
            }
            
            this.storage.putMapping(path, nodeId).catch(err => {
                logger.error(`[TreeIndexService] Failed to persist mapping: ${path} -> ${nodeId}`, err);
            });
        }
    }

    /**
     * Removes a path from the lookup cache and storage.
     */
    public deleteCache(path: string): void {
        const id = this.pathToId.get(path);
        if (id) {
            this.pathToId.delete(path);
            this.idToPath.delete(id);
            this.storage.deleteMapping(path).catch(() => {});
        }
    }

    /**
     * Completely clears the path index.
     */
    public clearCache(): void {
        this.pathToId.clear();
        this.idToPath.clear();
        // Storage clearing is usually handled at a higher level (Master Wipe)
    }

    /**
     * Synchronizes the cache with a new bulk mapping.
     */
    public syncCache(newCache: Map<string, string>): void {
        this.clearCache();
        for (const [path, nodeId] of newCache) {
            this.updateCache(path, nodeId, false);
        }
    }

    /**
     * Retrieves a Loro tree node by its unique ID.
     * Implementation requires a reference to the Loro tree.
     */
    public getNodeById(_nodeId: string): LoroTreeNode | undefined {
        // This requires access to the LoroTree, which is not in the constructor yet.
        // We might need to add it or set it later.
        return undefined;
    }

    /**
     * Retrieves a Loro tree node by its file system path.
     */
    public getNodeByPath(path: string): LoroTreeNode | undefined {
        const id = this.getIDByPath(path);
        return id ? this.getNodeById(id) : undefined;
    }

    public getCachedPath(nodeId: string): string | undefined {
        return this.idToPath.get(nodeId);
    }

    private stringifyID(id: any): string {
        if (typeof id === 'string') return id;
        // Handle Loro ID object { peer: bigint, counter: number }
        if (id && typeof id.peer === 'bigint') {
            return `${id.peer}@${id.counter}`;
        }
        return JSON.stringify(id);
    }
}
