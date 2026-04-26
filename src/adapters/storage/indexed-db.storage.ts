import { logger } from '../../core/engine/logger.service';
import { IBlobStorage, NoteLocalMeta } from './blob-storage';

/**
 * Concrete implementation of IBlobStorage using the browser's IndexedDB.
 */
export class IndexedDBBlobStorage implements IBlobStorage {
    /** The underlying IndexedDB database instance. */
    private db: IDBDatabase | null = null;
    /** Tracks whether the database connection is open and ready. */
    private initialized = false;
    /** The object store name for note metadata (hashes/frontiers). */
    private readonly metaStoreName = 'note-meta';
    /** The object store name for path-to-NodeID mappings. */
    private readonly mappingStoreName = 'reconciliation-mapping';

    /**
     * Initializes a new instance of the IndexedDBBlobStorage.
     * 
     * @param dbName The name of the IndexedDB database to use.
     * @param storeName The name of the object store within the database for snapshots.
     */
    constructor(private dbName: string = 'p2p-note-blobs', private storeName: string = 'snapshots') { }

    /**
     * Bootstraps the IndexedDB database and ensures the required object stores are created.
     * 
     * @returns A promise that resolves when the database is successfully initialized.
     * @throws {Event} Rejects if database opening fails.
     */
    async initialize(): Promise<void> {
        if (this.initialized) return;

        return new Promise<void>((resolve, reject) => {
            // Version bumped to 3 to support reconciliation-mapping store
            const request = indexedDB.open(this.dbName, 3);

            request.onupgradeneeded = (e: any) => {
                const db = e.target.result;
                // Store 1: Note snapshots (binary)
                if (!db.objectStoreNames.contains(this.storeName)) {
                    db.createObjectStore(this.storeName);
                    logger.info(`[Storage:IDB] Created store: ${this.storeName}`);
                }
                // Store 2: Note metadata (hash, frontiers, lastModified)
                if (!db.objectStoreNames.contains(this.metaStoreName)) {
                    db.createObjectStore(this.metaStoreName);
                    logger.info(`[Storage:IDB] Created store: ${this.metaStoreName}`);
                }
                // Store 3: Reconciliation mappings (path <-> nodeId)
                if (!db.objectStoreNames.contains(this.mappingStoreName)) {
                    db.createObjectStore(this.mappingStoreName);
                    logger.info(`[Storage:IDB] Created store: ${this.mappingStoreName}`);
                }
            };

            request.onsuccess = (e: any) => {
                this.db = e.target.result;
                this.initialized = true;
                logger.info(`[Storage:IDB] ${this.dbName} initialized (v3)`);
                resolve();
            };

            request.onerror = (e) => {
                logger.error('[Storage:IDB] Failed to init IndexedDB', e);
                reject(e);
            };
        });
    }

    /**
     * Retrieves a binary blob from the storage by its unique ID.
     * 
     * @param id The unique identifier (usually a content hash) of the blob.
     * @returns The raw binary data (Uint8Array) if found, otherwise undefined.
     * @throws {Error} if the storage is not yet initialized.
     */
    async get(id: string): Promise<Uint8Array | undefined> {
        if (!this.db) throw new Error('Storage not initialized');

        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction(this.storeName, 'readonly');
            const store = tx.objectStore(this.storeName);
            const req = store.get(id);

            req.onsuccess = () => resolve(req.result);
            req.onerror = (e) => reject(e);
        });
    }

    /**
     * Stores a binary blob in the storage under a specific ID.
     * This is a content-addressable storage (CAS) operation.
     * 
     * @param id The unique identifier for the blob.
     * @param data The raw binary data to store.
     * @returns A promise that resolves when the data is written.
     * @throws {Error} if the storage is not yet initialized.
     */
    async put(id: string, data: Uint8Array): Promise<void> {
        if (!this.db) throw new Error('Storage not initialized');

        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction(this.storeName, 'readwrite');
            const store = tx.objectStore(this.storeName);
            store.put(data, id);

            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    /**
     * Removes a blob from the storage by its ID.
     * 
     * @param id The unique identifier of the blob to delete.
     * @returns A promise that resolves when the deletion is confirmed.
     * @throws {Error} if the storage is not yet initialized.
     */
    async delete(id: string): Promise<void> {
        if (!this.db) throw new Error('Storage not initialized');

        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction(this.storeName, 'readwrite');
            const store = tx.objectStore(this.storeName);
            store.delete(id);

            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    /**
     * Clears all blobs from the primary object store.
     * Use with caution as this action is Irreversible.
     * 
     * @returns A promise that resolves when the clear operation completes.
     */
    async clear(): Promise<void> {
        if (!this.db) return;

        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction([this.storeName, this.metaStoreName], 'readwrite');
            tx.objectStore(this.storeName).clear();
            tx.objectStore(this.metaStoreName).clear();

            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    /**
     * Gracefully closes the connection to the IndexedDB database.
     * Frees underlying browser resources.
     * 
     * @returns A promise that resolves when the connection is closed.
     */
    async destroy(): Promise<void> {
        if (this.db) {
            this.db.close();
            this.db = null;
            this.initialized = false;
        }
    }

    // --- Metadata Methods ---

    /**
     * Retrieves local metadata for a note (hash, frontiers, lastModified).
     * @param nodeId - The Loro tree node ID string.
     */
    async getNoteMeta(nodeId: string): Promise<NoteLocalMeta | undefined> {
        if (!this.db) throw new Error('Storage not initialized');

        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction(this.metaStoreName, 'readonly');
            const store = tx.objectStore(this.metaStoreName);
            const req = store.get(nodeId);

            req.onsuccess = () => resolve(req.result);
            req.onerror = (e) => reject(e);
        });
    }

    /**
     * Stores or updates local metadata for a note.
     * @param nodeId - The Loro tree node ID string.
     * @param meta - The metadata to store.
     */
    async putNoteMeta(nodeId: string, meta: NoteLocalMeta): Promise<void> {
        if (!this.db) throw new Error('Storage not initialized');

        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction(this.metaStoreName, 'readwrite');
            const store = tx.objectStore(this.metaStoreName);
            store.put(meta, nodeId);

            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    /**
     * Retrieves all note metadata entries.
     * Used to build the manifest during peer handshake.
     * @returns A Map of nodeId → NoteLocalMeta.
     */
    async getAllNoteMeta(): Promise<Map<string, NoteLocalMeta>> {
        if (!this.db) throw new Error('Storage not initialized');

        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction(this.metaStoreName, 'readonly');
            const store = tx.objectStore(this.metaStoreName);
            const req = store.openCursor();
            
            const results = new Map<string, NoteLocalMeta>();

            req.onsuccess = (e: any) => {
                const cursor = e.target.result;
                if (cursor) {
                    // cursor.key is the nodeId, cursor.value is the NoteLocalMeta
                    results.set(cursor.key as string, cursor.value);
                    cursor.continue(); // Move to the next record
                } else {
                    // Cursor is null when all records have been iterated
                    resolve(results);
                }
            };

            req.onerror = (e) => reject(e);
        });
    }

    /**
     * Deletes note metadata for a specific node.
     * @param nodeId - The Loro tree node ID string.
     */
    async deleteNoteMeta(nodeId: string): Promise<void> {
        if (!this.db) throw new Error('Storage not initialized');

        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction(this.metaStoreName, 'readwrite');
            const store = tx.objectStore(this.metaStoreName);
            store.delete(nodeId);

            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    /**
     * Retrieves the NodeID associated with a specific file system path.
     * 
     * @param path The full file system path.
     * @returns The NodeID if found, otherwise undefined.
     */
    async getMapping(path: string): Promise<string | undefined> {
        if (!this.db) throw new Error('Storage not initialized');
        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction(this.mappingStoreName, 'readonly');
            const store = tx.objectStore(this.mappingStoreName);
            const req = store.get(path);
            req.onsuccess = () => resolve(req.result);
            req.onerror = (e) => reject(e);
        });
    }

    /**
     * Stores a mapping between a file system path and a NodeID.
     * 
     * @param path The full file system path.
     * @param nodeId The Loro tree node ID.
     */
    async putMapping(path: string, nodeId: string): Promise<void> {
        if (!this.db) throw new Error('Storage not initialized');
        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction(this.mappingStoreName, 'readwrite');
            const store = tx.objectStore(this.mappingStoreName);
            store.put(nodeId, path);
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    /**
     * Deletes a mapping for a specific path.
     * 
     * @param path The file system path to remove.
     */
    async deleteMapping(path: string): Promise<void> {
        if (!this.db) throw new Error('Storage not initialized');
        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction(this.mappingStoreName, 'readwrite');
            const store = tx.objectStore(this.mappingStoreName);
            store.delete(path);
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    /**
     * Retrieves all path-to-NodeID mappings from storage.
     * Used during boot to rehydrate the reconciliation state.
     * 
     * @returns A Map of path → nodeId.
     */
    async getAllMappings(): Promise<Map<string, string>> {
        if (!this.db) throw new Error('Storage not initialized');
        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction(this.mappingStoreName, 'readonly');
            const store = tx.objectStore(this.mappingStoreName);
            const req = store.openCursor();
            const results = new Map<string, string>();
            req.onsuccess = (e: any) => {
                const cursor = e.target.result;
                if (cursor) {
                    results.set(cursor.key as string, cursor.value as string);
                    cursor.continue();
                } else {
                    resolve(results);
                }
            };
            req.onerror = (e) => reject(e);
        });
    }
}
