import { App, Events, debounce } from 'obsidian';
import { LoroDoc } from 'loro-crdt';
import { P2PSettings } from '../settings';
import { logger } from './logger.service';
import { IBlobStorage } from './storage/blob-storage';
import { LruCache } from '../utils/lru-cache';
import { INoteBlobService } from './interfaces';

/**
 * Manages the lifecycle of individual Markdown note Loro Documents.
 * Coordinates between RAM (LRU Cache) and Persistence (IBlobStorage).
 */
export class NoteBlobService implements INoteBlobService {
    private cache: LruCache<LoroDoc>;
    private mainPeerId: string | null = null;
    private initialized = false;
    private saveDebouncers: Map<string, any> = new Map();

    constructor(
        private app: App, 
        private settings: P2PSettings, 
        private events: Events,
        private storage: IBlobStorage
    ) {
        // Lightweight constructor - only setup RAM data structures
        this.cache = new LruCache<LoroDoc>({
            maxSize: this.settings.maxLruNoteDocs || 30,
            onEvict: async (id, doc) => {
                try {
                    logger.debug(`[NoteBlob] Evicting ${id} to persistent storage`);
                    await this.flushSnapshot(id, doc, true);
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

        // 4. Subscribe to Updates
        doc.subscribeLocalUpdates(update => {
            this.events.trigger('note:local-update', nodeId, update);
            this.scheduleSave(nodeId, doc);
        });
        
        doc.subscribe(event => {
            if (event.by === 'import') {
                this.scheduleSave(nodeId, doc);
            }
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
        await this.flushAll();
        this.cache.forEach(doc => doc.detach());
        this.cache.clear();
        await this.storage.clear();
        logger.info('[NoteBlob] All persistent and RAM note blobs cleared');
    }

    async flushSnapshot(nodeId: string, doc: LoroDoc, force: boolean = false) {
        try {
            const snapshot = doc.export({ mode: 'snapshot' });
            await this.storage.put(nodeId, snapshot);
            logger.debug(`[NoteBlob] Saved snapshot for ${nodeId.substring(0, 8)} (${snapshot.byteLength} bytes)`);
            if (force) {
                const debouncer = this.saveDebouncers.get(nodeId);
                if (debouncer) {
                    debouncer.cancel();
                    this.saveDebouncers.delete(nodeId);
                }
            }
        } catch (err) {
            logger.error(`[NoteBlob] Flush failed for ${nodeId}`, err);
        }
    }

    /**
     * Returns the binary encoded Version Vector for a specific note's CRDT.
     * Used for proactive handshaking.
     */
    public async getVV(nodeId: string): Promise<Uint8Array> {
        const doc = await this.getDoc(nodeId);
        return doc.version().encode();
    }

    private scheduleSave(nodeId: string, doc: LoroDoc) {
        let debouncer = this.saveDebouncers.get(nodeId);
        if (!debouncer) {
            debouncer = debounce(async () => {
                await this.flushSnapshot(nodeId, doc);
                this.saveDebouncers.delete(nodeId);
            }, 2000, true);
            this.saveDebouncers.set(nodeId, debouncer);
        }
        debouncer();
    }

    public async flushAll() {
        logger.info(`[NoteBlob] Flushing all ${this.saveDebouncers.size} pending note snapshots...`);
        const promises: Promise<void>[] = [];
        
        // Use the cache to find all active docs that have pending debouncers
        for (const nodeId of Array.from(this.saveDebouncers.keys())) {
            const doc = this.cache.get(nodeId);
            if (doc) {
                promises.push(this.flushSnapshot(nodeId, doc, true));
            }
        }
        
        await Promise.all(promises);
        logger.info('[NoteBlob] Flush all complete');
    }

    destroy() {
        this.flushAll(); 
        this.cache.forEach(doc => doc.detach());
        this.cache.clear();
        this.storage.destroy();
    }
}
