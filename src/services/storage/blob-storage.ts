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
}
