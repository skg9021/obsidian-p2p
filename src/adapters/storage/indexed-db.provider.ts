import { logger } from '../../core/engine/logger.service';
import { IBlobStorage } from './blob-storage';
import { IDocStorage, IMetadataStorage, IMappingStorage, NoteLocalMeta } from '../../core/interfaces/storage';

/**
 * Concrete implementation of IDocStorage, IMetadataStorage, and IMappingStorage
 * using the browser's IndexedDB.
 */
export class IndexedDBStorageProvider implements IDocStorage, IMetadataStorage, IMappingStorage, IBlobStorage {
    /** The underlying IndexedDB database instance. */
    private db: IDBDatabase | null = null;
    /** Underlying initialization promise to prevent race conditions. */
    private initPromise: Promise<void> | null = null;
    /** Flag indicating if the storage has been initialized. */
    private initialized: boolean = false;
    /** Store name for note snapshots. */
    private snapshotStoreName: string = 'snapshots';
    /** Store name for note metadata. */
    private metaStoreName: string = 'metadata';
    /** Store name for reconciliation mappings. */
    private mappingStoreName: string = 'mappings';

    /**
     * Initializes a new instance of the IndexedDBStorageProvider.
     * 
     * @param dbName The name of the IndexedDB database to use.
     */
    constructor(private dbName: string = 'p2p-note-blobs') { }

    /**
     * Bootstraps the IndexedDB database and ensures the required object stores are created.
     * 
     * @returns A promise that resolves when the database is successfully initialized.
     * @throws {Event} Rejects if database opening fails.
     */
    async initialize(): Promise<void> {
        if (this.initialized) return;
        if (this.initPromise) return this.initPromise;

        this.initPromise = new Promise<void>((resolve, reject) => {
            // Version bumped to 4 to support reconciliation-mapping store consistently
            const request = indexedDB.open(this.dbName, 4);

            request.onupgradeneeded = (e: any) => {
                const db = e.target.result;
                // Store 1: Note snapshots (binary)
                if (!db.objectStoreNames.contains(this.snapshotStoreName)) {
                    db.createObjectStore(this.snapshotStoreName);
                    logger.info(`[Storage:IDB] Created store: ${this.snapshotStoreName}`);
                }
                // Store 2: Note metadata (hash, frontiers, lastModified, versionVector)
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
                logger.info(`[Storage:IDB] ${this.dbName} initialized (v4)`);
                resolve();
            };

            request.onerror = (e) => {
                logger.error('[Storage:IDB] Failed to init IndexedDB', e);
                this.initPromise = null;
                reject(e);
            };
        });

        return this.initPromise;
    }

    /**
     * Internal helper to ensure database is ready before any CRUD operation.
     */
    private async ensureReady(): Promise<IDBDatabase> {
        if (this.db) return this.db;
        if (this.initPromise) {
            await this.initPromise;
            if (this.db) return this.db;
        }
        throw new Error('Storage not initialized');
    }

    // --- IDocStorage / IBlobStorage snapshot methods ---

    /**
     * Retrieves a binary blob from the storage by its unique ID.
     */
    async load(docId: string): Promise<Uint8Array | undefined> {
        const db = await this.ensureReady();

        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.snapshotStoreName, 'readonly');
            const store = tx.objectStore(this.snapshotStoreName);
            const req = store.get(docId);

            req.onsuccess = () => resolve(req.result);
            req.onerror = (e) => reject(e);
        });
    }

    /**
     * Alias for load() to support legacy IBlobStorage.
     */
    async get(id: string): Promise<Uint8Array | undefined> {
        return this.load(id);
    }

    /**
     * Stores a binary blob in the storage under a specific ID.
     */
    async save(docId: string, data: Uint8Array): Promise<void> {
        const db = await this.ensureReady();

        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.snapshotStoreName, 'readwrite');
            const store = tx.objectStore(this.snapshotStoreName);
            store.put(data, docId);

            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    /**
     * Alias for save() to support legacy IBlobStorage.
     */
    async put(id: string, data: Uint8Array): Promise<void> {
        return this.save(id, data);
    }

    /**
     * Removes a document snapshot from the storage.
     */
    async remove(docId: string): Promise<void> {
        const db = await this.ensureReady();

        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.snapshotStoreName, 'readwrite');
            const store = tx.objectStore(this.snapshotStoreName);
            store.delete(docId);

            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    /**
     * Alias for remove() to support legacy IBlobStorage.
     */
    async delete(id: string): Promise<void> {
        return this.remove(id);
    }

    /**
     * Placeholder for sub-document loading. 
     * To be implemented in future phases.
     */
    async loadSubdocs(_parentDocId: string): Promise<string[]> {
        return [];
    }

    /**
     * Clears all blobs from all object stores.
     */
    async clear(): Promise<void> {
        const db = await this.ensureReady();

        return new Promise((resolve, reject) => {
            const tx = db.transaction([this.snapshotStoreName, this.metaStoreName, this.mappingStoreName], 'readwrite');
            tx.objectStore(this.snapshotStoreName).clear();
            tx.objectStore(this.metaStoreName).clear();
            tx.objectStore(this.mappingStoreName).clear();

            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    /**
     * Gracefully closes the connection to the IndexedDB database.
     */
    async destroy(): Promise<void> {
        if (this.db) {
            this.db.close();
            this.db = null;
            this.initialized = false;
            this.initPromise = null;
        }
    }

    // --- IMetadataStorage / IBlobStorage metadata methods ---

    /**
     * Retrieves local metadata for a note.
     */
    async getNoteMeta(nodeId: string): Promise<NoteLocalMeta | undefined> {
        const db = await this.ensureReady();

        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.metaStoreName, 'readonly');
            const store = tx.objectStore(this.metaStoreName);
            const req = store.get(nodeId);

            req.onsuccess = () => resolve(req.result);
            req.onerror = (e) => reject(e);
        });
    }

    /**
     * Stores or updates local metadata for a note.
     */
    async putNoteMeta(nodeId: string, meta: NoteLocalMeta): Promise<void> {
        const db = await this.ensureReady();

        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.metaStoreName, 'readwrite');
            const store = tx.objectStore(this.metaStoreName);
            store.put(meta, nodeId);

            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    /**
     * Retrieves all note metadata entries.
     */
    async getAllNoteMeta(): Promise<Map<string, NoteLocalMeta>> {
        const db = await this.ensureReady();

        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.metaStoreName, 'readonly');
            const store = tx.objectStore(this.metaStoreName);
            const req = store.openCursor();
            
            const results = new Map<string, NoteLocalMeta>();

            req.onsuccess = (e: any) => {
                const cursor = e.target.result;
                if (cursor) {
                    results.set(cursor.key as string, cursor.value);
                    cursor.continue();
                } else {
                    resolve(results);
                }
            };

            req.onerror = (e) => reject(e);
        });
    }

    /**
     * Deletes note metadata for a specific node.
     */
    async deleteNoteMeta(nodeId: string): Promise<void> {
        const db = await this.ensureReady();

        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.metaStoreName, 'readwrite');
            const store = tx.objectStore(this.metaStoreName);
            store.delete(nodeId);

            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    // --- IMappingStorage Methods ---

    /**
     * Retrieves the NodeID associated with a specific file system path.
     */
    async getMapping(path: string): Promise<string | undefined> {
        const db = await this.ensureReady();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.mappingStoreName, 'readonly');
            const store = tx.objectStore(this.mappingStoreName);
            const req = store.get(path);
            req.onsuccess = () => resolve(req.result);
            req.onerror = (e) => reject(e);
        });
    }

    /**
     * Stores a mapping between a file system path and a NodeID.
     */
    async putMapping(path: string, nodeId: string): Promise<void> {
        const db = await this.ensureReady();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.mappingStoreName, 'readwrite');
            const store = tx.objectStore(this.mappingStoreName);
            store.put(nodeId, path);
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    /**
     * Deletes a mapping for a specific path.
     */
    async deleteMapping(path: string): Promise<void> {
        const db = await this.ensureReady();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.mappingStoreName, 'readwrite');
            const store = tx.objectStore(this.mappingStoreName);
            store.delete(path);
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    /**
     * Retrieves all path-to-NodeID mappings from storage.
     */
    async getAllMappings(): Promise<Map<string, string>> {
        const db = await this.ensureReady();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.mappingStoreName, 'readonly');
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
