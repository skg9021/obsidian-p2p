import { App, TFile, Notice } from 'obsidian';
import { LoroDoc, LoroText } from 'loro-crdt';
import { P2PSettings } from '../settings';
import { logger } from './logger.service';

/**
 * Manages the lifecycle of individual Markdown note Loro Documents.
 * Handles LRU caching in RAM and offloading to IndexedDB.
 */
export class NoteBlobService {
    private ramCache: Map<string, LoroDoc> = new Map(); // nodeId -> LoroDoc
    private lruQueue: string[] = []; // nodeId queue
    private db: IDBDatabase | null = null;
    private initialized = false;
    private mainPeerId: string | null = null;
    private onLocalUpdate: ((nodeId: string, update: Uint8Array) => void) | null = null;

    constructor(private app: App, private settings: P2PSettings) {}

    async initialize() {
        if (this.initialized) return;
        return new Promise<void>((resolve, reject) => {
            const request = indexedDB.open('p2p-note-blobs', 1);
            request.onupgradeneeded = (e: any) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains('snapshots')) {
                    db.createObjectStore('snapshots');
                }
            };
            request.onsuccess = (e: any) => {
                this.db = e.target.result;
                this.initialized = true;
                logger.info('[NoteBlob] IndexedDB initialized');
                resolve();
            };
            request.onerror = (e) => {
                logger.error('[NoteBlob] Failed to init IndexedDB', e);
                reject(e);
            };
        });
    }

    setMainPeerId(peerId: string) {
        this.mainPeerId = peerId;
    }

    setOnLocalUpdate(cb: (nodeId: string, update: Uint8Array) => void) {
        this.onLocalUpdate = cb;
    }

    /**
     * Gets or creates a LoroDoc for a specific note.
     * Loads from IndexedDB if not in RAM.
     */
    async getDoc(nodeId: string, initialSnapshot?: Uint8Array): Promise<LoroDoc> {
        // 1. Check RAM Cache
        if (this.ramCache.has(nodeId)) {
            this.updateLRU(nodeId);
            return this.ramCache.get(nodeId)!;
        }

        // 2. Check IndexedDB
        let snapshot = initialSnapshot;
        if (!snapshot) {
            snapshot = await this.loadFromDisk(nodeId);
        }

        // 3. Create Doc
        // Note: We use the same PeerID as the main doc to ensure stable authorship
        const doc = new LoroDoc();
        if (this.mainPeerId) {
            try {
                // @ts-ignore - setPeerId is available in modern Loro-WASM
                if ((doc as any).setPeerId) (doc as any).setPeerId(this.mainPeerId);
                else if ((doc as any).set_peer_id) (doc as any).set_peer_id(this.mainPeerId);
            } catch (e) {
                logger.warn('[NoteBlob] Could not set stable PeerID on note doc', e);
            }
        }

        if (snapshot) {
            try {
                doc.import(snapshot);
            } catch (e) {
                logger.error(`[NoteBlob] Failed to import snapshot for ${nodeId}`, e);
            }
        }

        // 4. Subscribe to Local Updates
        doc.subscribeLocalUpdates(update => {
            if (this.onLocalUpdate) {
                this.onLocalUpdate(nodeId, update);
            }
        });

        // 4. Add to LRU
        this.ramCache.set(nodeId, doc);
        this.updateLRU(nodeId);
        this.evictIfNecessary();

        return doc;
    }

    private updateLRU(nodeId: string) {
        this.lruQueue = this.lruQueue.filter(id => id !== nodeId);
        this.lruQueue.push(nodeId);
    }

    private async evictIfNecessary() {
        const max = this.settings.maxLruNoteDocs || 30; // Increased default from 10 to 30
        while (this.lruQueue.length > max) {
            const victimId = this.lruQueue.shift();
            if (victimId) {
                const doc = this.ramCache.get(victimId);
                if (doc) {
                    logger.debug(`[NoteBlob] Evicting ${victimId} from RAM to IndexedDB`);
                    const snapshot = doc.export({ mode: 'snapshot' });
                    await this.saveToDisk(victimId, snapshot);
                    // doc.detach(); // Potentially unsafe due to async checkpoint timers
                    this.ramCache.delete(victimId);
                }
            }
        }
    }

    async saveToDisk(id: string, data: Uint8Array): Promise<void> {
        if (!this.db) return;
        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction('snapshots', 'readwrite');
            const store = tx.objectStore('snapshots');
            store.put(data, id);
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e);
        });
    }

    async loadFromDisk(id: string): Promise<Uint8Array | undefined> {
        if (!this.db) return undefined;
        return new Promise((resolve, reject) => {
            const tx = this.db!.transaction('snapshots', 'readonly');
            const store = tx.objectStore('snapshots');
            const req = store.get(id);
            req.onsuccess = () => resolve(req.result);
            req.onerror = (e) => reject(e);
        });
    }

    /**
     * Aggressive Replication: Store a blob received from the network
     * directly into IndexedDB without necessarily loading it into RAM.
     */
    async storeExternalSnapshot(hash: string, data: Uint8Array) {
        await this.saveToDisk(hash, data);
        logger.info(`[NoteBlob] Replicated blob ${hash.substring(0, 8)} to local persistence`);
    }

    /**
     * Computes the SHA-256 hash of a snapshot for the Registry.
     */
    async computeHash(data: Uint8Array): Promise<string> {
        const hashBuffer = await crypto.subtle.digest('SHA-256', data as any);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    }

    /**
     * Imports a remote update for a specific note.
     * Loads the doc into RAM if needed.
     */
    async importRemoteUpdate(nodeId: string, update: Uint8Array) {
        const doc = await this.getDoc(nodeId);
        try {
            doc.import(update);
            doc.commit();
        } catch (e) {
            logger.error(`[NoteBlob] Failed to import remote update for ${nodeId}`, e);
        }
    }

    destroy() {
        this.ramCache.forEach(doc => doc.detach());
        this.ramCache.clear();
        if (this.db) this.db.close();
    }
}
