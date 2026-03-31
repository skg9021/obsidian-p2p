import { App, Events } from 'obsidian';
import { LoroDoc } from 'loro-crdt';
import { P2PSettings } from '../settings';
import { logger } from './logger.service';
import { IBlobStorage } from './storage/blob-storage';
import { LruCache } from '../utils/lru-cache';

/**
 * Manages the lifecycle of individual Markdown note Loro Documents.
 * Coordinates between RAM (LRU Cache) and Persistence (IBlobStorage).
 */
export class NoteBlobService {
    private cache: LruCache<LoroDoc>;
    private mainPeerId: string | null = null;
    private initialized = false;

    constructor(
        private app: App, 
        private settings: P2PSettings, 
        private events: Events,
        private storage: IBlobStorage
    ) {
        this.cache = new LruCache<LoroDoc>({
            maxSize: this.settings.maxLruNoteDocs || 30,
            onEvict: async (id, doc) => {
                try {
                    logger.debug(`[NoteBlob] Evicting ${id} to persistent storage`);
                    const snapshot = doc.export({ mode: 'snapshot' });
                    await this.storage.put(id, snapshot);
                } catch (err) {
                    logger.error(`[NoteBlob] Eviction failed for ${id}:`, err);
                }
            }
        });
    }

    async initialize() {
        if (this.initialized) return;
        await this.storage.initialize();
        this.initialized = true;
        logger.info('[NoteBlob] Initialized with storage backend');
    }

    setMainPeerId(peerId: string) {
        this.mainPeerId = peerId;
    }

    /**
     * Gets or creates a LoroDoc for a specific note.
     * Loads from persistent storage if not in RAM.
     */
    async getDoc(nodeId: string, initialSnapshot?: Uint8Array): Promise<LoroDoc> {
        // 1. Check RAM Cache
        const cachedDoc = this.cache.get(nodeId);
        if (cachedDoc) {
            return cachedDoc;
        }

        // 2. Check Persistent Storage
        let snapshot = initialSnapshot;
        if (!snapshot) {
            try {
                snapshot = await this.storage.get(nodeId);
            } catch (err) {
                logger.error(`[NoteBlob] Persistent storage read failed for ${nodeId}`, err);
            }
        }

        // 3. Create Doc
        const doc = new LoroDoc();
        this.configureDoc(doc);

        if (snapshot) {
            try {
                doc.import(snapshot);
            } catch (e) {
                logger.error(`[NoteBlob] Failed to import snapshot for ${nodeId}`, e);
            }
        }

        // 4. Subscribe to Local Updates
        doc.subscribeLocalUpdates(update => {
            this.events.trigger('note:local-update', nodeId, update);
        });

        // 5. Add to RAM Cache
        this.cache.put(nodeId, doc);

        return doc;
    }

    private configureDoc(doc: LoroDoc) {
        if (this.mainPeerId) {
            try {
                // @ts-ignore - setPeerId is available in modern Loro-WASM
                if ((doc as any).setPeerId) (doc as any).setPeerId(this.mainPeerId);
                else if ((doc as any).set_peer_id) (doc as any).set_peer_id(this.mainPeerId);
            } catch (e) {
                logger.warn('[NoteBlob] Could not set stable PeerID on note doc', e);
            }
        }
    }

    /**
     * Aggressive Replication: Store a blob received from the network
     * directly into persistent storage without necessarily loading it into RAM.
     */
    async storeExternalSnapshot(hash: string, data: Uint8Array) {
        try {
            await this.storage.put(hash, data);
            logger.info(`[NoteBlob] Replicating blob ${hash.substring(0, 8)} to persistence`);
        } catch (err) {
            logger.error(`[NoteBlob] Failed to store external snapshot ${hash}`, err);
        }
    }

    async getStoredSnapshot(hash: string): Promise<Uint8Array | undefined> {
        return this.storage.get(hash);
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

    async getDocFromSnapshot(nodeId: string, snapshot: Uint8Array): Promise<LoroDoc> {
        return this.getDoc(nodeId, snapshot);
    }

    async clearAll() {
        this.cache.forEach(doc => doc.detach());
        this.cache.clear();
        await this.storage.clear();
        logger.info('[NoteBlob] All persistent and RAM note blobs cleared');
    }

    destroy() {
        this.cache.forEach(doc => doc.detach());
        this.cache.clear();
        this.storage.destroy();
    }
}
