import { logger } from '../logger.service';
import { IBlobStorage } from './blob-storage';

/**
 * Concrete implementation of IBlobStorage using the browser's IndexedDB.
 */
export class IndexedDBBlobStorage implements IBlobStorage {
    private db: IDBDatabase | null = null;
    private initialized = false;

    constructor(private dbName: string = 'p2p-note-blobs', private storeName: string = 'snapshots') {}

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

    async destroy(): Promise<void> {
        if (this.db) {
            this.db.close();
            this.db = null;
            this.initialized = false;
        }
    }
}
