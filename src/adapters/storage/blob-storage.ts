/**
 * Local-only metadata for a note stored in IndexedDB.
 * This data is NEVER placed in the root LoroDoc — it exists purely for
 * local divergence detection and manifest-based handshake.
 */
export interface NoteLocalMeta {
    /** SHA-256 hex string of the note's current getText() content. */
    hash: string;
    /** Binary-encoded Loro Frontiers of the note's LoroDoc. */
    frontiers: Uint8Array;
    /** Unix timestamp (ms) of the last modification. */
    lastModified: number;
}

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
     * Retrieves the NodeID associated with a specific file system path from persistent storage.
     */
    getMapping(path: string): Promise<string | undefined>;
    /**
     * Stores a path-to-NodeID mapping in persistent storage.
     */
    putMapping(path: string, nodeId: string): Promise<void>;
    /**
     * Deletes a mapping from persistent storage.
     */
    deleteMapping(path: string): Promise<void>;
    /**
     * Retrieves all persisted path-to-NodeID mappings.
     */
    getAllMappings(): Promise<Map<string, string>>;
}
