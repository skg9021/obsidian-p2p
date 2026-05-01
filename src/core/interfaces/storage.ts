/**
 * NoteLocalMeta represents the local synchronization metadata for a note.
 * This data is used to build manifests for peer handshakes without
 * requiring full document deserialization.
 */
export interface NoteLocalMeta {
    /** SHA-256 hex string of the note's current content. */
    hash: string;
    /** Binary-encoded Loro Frontiers of the note's LoroDoc. */
    frontiers: Uint8Array;
    /** 
     * Binary-encoded Loro VersionVector. 
     * CRITICAL PERFORMANCE OPTIMIZATION: Cached here to avoid expensive O(N) runtime 
     * deserialization of the full CRDT blob during peer handshakes. 
     * Allows O(1) comparison of document states.
     */
    versionVector: Uint8Array;
    /** Unix timestamp (ms) of the last modification. */
    lastModified: number;
}

/**
 * IDocStorage is a pure CRDT persistence contract.
 * It deals exclusively in raw binary blobs representing CRDT snapshots.
 */
export interface IDocStorage {
    /** Loads a raw CRDT snapshot by its ID. */
    load(docId: string): Promise<Uint8Array | undefined>;
    /** Saves a raw CRDT snapshot. */
    save(docId: string, data: Uint8Array): Promise<void>;
    /** 
     * Identifies all sub-documents associated with a parent document.
     * Returns an array of child document IDs.
     */
    loadSubdocs(parentDocId: string): Promise<string[]>;
    /** Deletes a document snapshot. */
    remove(docId: string): Promise<void>;
}

/**
 * IMetadataStorage handles fast-access sync metadata.
 * This is an index for lightning-fast peer discovery handshakes, providing
 * instant access to document versions without reading full history blobs.
 */
export interface IMetadataStorage {
    /** Retrieves local metadata for a specific node. */
    getNoteMeta(nodeId: string): Promise<NoteLocalMeta | undefined>;
    /** Stores or updates local metadata for a node. */
    putNoteMeta(nodeId: string, meta: NoteLocalMeta): Promise<void>;
    /** Retrieves all note metadata entries for manifest building. */
    getAllNoteMeta(): Promise<Map<string, NoteLocalMeta>>;
    /** Deletes metadata for a specific node. */
    deleteNoteMeta(nodeId: string): Promise<void>;
}

/**
 * IMappingStorage handles path-to-NodeID mappings.
 * It is used primarily by the VaultReconciler to link the file system to CRDTs.
 */
export interface IMappingStorage {
    /** Retrieves the NodeID associated with a file path. */
    getMapping(path: string): Promise<string | undefined>;
    /** Stores a path-to-NodeID mapping. */
    putMapping(path: string, nodeId: string): Promise<void>;
    /** Deletes a mapping for a specific path. */
    deleteMapping(path: string): Promise<void>;
    /** Retrieves all mappings, typically used during system boot. */
    getAllMappings(): Promise<Map<string, string>>;
}
