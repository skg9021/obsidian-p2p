import { logger } from '../logger.service';
import { IBlobStorage } from './blob-storage';

/**
 * Concrete implementation of IBlobStorage using the browser's IndexedDB.
 */
export class IndexedDBBlobStorage implements IBlobStorage {
    private db: IDBDatabase | null = null;
    private initialized = false;

    /**
     * Initializes a new instance of the IndexedDBBlobStorage.
     * 
     * @param dbName The name of the IndexedDB database to use.
     * @param storeName The name of the object store within the database.
     */
    constructor(private dbName: string = 'p2p-note-blobs', private storeName: string = 'snapshots') {}

    /**
     * Bootstraps the IndexedDB database and ensures the required object stores are created.
     * 
     * @returns A promise that resolves when the database is successfully initialized.
     * @throws {Event} Rejects if database opening fails.
     */
    async initialize(): Promise<void> {
        if (this.initialized) return;
        
        return new Promise<void>((resolve, reject) => {
            const request = indexedDB.open(this.dbName, 1);
            
            request.onupgradeneeded = (e: any) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(this.storeName)) {
                    db.createObjectStore(this.storeName);
                }
            };
            
            request.onsuccess = (e: any) => {
                this.db = e.target.result;
                this.initialized = true;
                logger.info(`[Storage:IDB] ${this.dbName} initialized`);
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
            const tx = this.db!.transaction(this.storeName, 'readwrite');
            const store = tx.objectStore(this.storeName);
            store.clear();
            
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
}
