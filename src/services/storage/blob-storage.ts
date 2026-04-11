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
    initialize(): Promise<void>;
    get(id: string): Promise<Uint8Array | undefined>;
    put(id: string, data: Uint8Array): Promise<void>;
    delete(id: string): Promise<void>;
    clear(): Promise<void>;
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
}
