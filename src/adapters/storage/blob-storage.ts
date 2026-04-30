import { NoteLocalMeta } from '../../core/interfaces/storage';

/**
 * Strategic interface for binary content-addressable storage (CAS).
 * This abstracts away the underlying database (IndexedDB, FileSystem, etc.)
 */
export interface IBlobStorage {
    /** Opens the database connection and ensures schema integrity. */
    initialize(): Promise<void>;
    /** Retrieves a binary blob by its unique ID. */
    get(id: string): Promise<Uint8Array | undefined>;
    /** Stores a binary blob under a unique ID (CAS). */
    put(id: string, data: Uint8Array): Promise<void>;
    /** Deletes a binary blob. */
    delete(id: string): Promise<void>;
    /** Purges all blobs and metadata. */
    clear(): Promise<void>;
    /** Closes the database connection. */
    destroy(): Promise<void>;

    /**
     * Retrieves local metadata for a note (hash, frontiers, lastModified).
     * @param nodeId - The Loro tree node ID string.
     */
    getNoteMeta(nodeId: string): Promise<NoteLocalMeta | undefined>;

    /**
     * Stores or updates local metadata for a note.
     * @param nodeId - The Loro tree node ID string.
     * @param meta - The metadata to store.
     */
    putNoteMeta(nodeId: string, meta: NoteLocalMeta): Promise<void>;

    /**
     * Retrieves all note metadata entries.
     * Used to build the manifest during peer handshake.
     * @returns A Map of nodeId → NoteLocalMeta.
     */
    getAllNoteMeta(): Promise<Map<string, NoteLocalMeta>>;

    /**
     * Deletes note metadata for a specific node.
     * @param nodeId - The Loro tree node ID string.
     */
    deleteNoteMeta(nodeId: string): Promise<void>;

    /**
     * Retrieves the NodeID associated with a specific file system path.
     * 
     * @param path The full file system path.
     * @returns The NodeID if found, otherwise undefined.
     */
    getMapping(path: string): Promise<string | undefined>;

    /**
     * Stores a mapping between a file system path and a NodeID.
     * 
     * @param path The full file system path.
     * @param nodeId The Loro tree node ID.
     */
    putMapping(path: string, nodeId: string): Promise<void>;

    /**
     * Deletes a mapping for a specific path.
     * 
     * @param path The file system path to remove.
     */
    deleteMapping(path: string): Promise<void>;

    /**
     * Retrieves all path-to-NodeID mappings from storage.
     * Used during boot to rehydrate the reconciliation state.
     * 
     * @returns A Map of path → nodeId.
     */
    getAllMappings(): Promise<Map<string, string>>;
}

export { NoteLocalMeta };
