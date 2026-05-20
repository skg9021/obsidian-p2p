import { App, Events, debounce } from 'obsidian';
import { LoroDoc, encodeFrontiers, decodeImportBlobMeta } from 'loro-crdt';
import { P2PSettings } from '../../settings';
import { logger } from '../../utils/logger';
import { IDocStorage, IMetadataStorage, NoteLocalMeta } from '../interfaces/storage';
import { LruCache } from '../../utils/lru-cache';
import { IDocRepository } from '../interfaces';

/**
 * Manages the lifecycle of individual Markdown note Loro Documents.
 * Coordinates between RAM (LRU Cache) and Persistence (IDocStorage & IMetadataStorage).
 */
export class DocRepository implements IDocRepository {
    /** RAM cache for open LoroDocs to avoid redundant IndexedDB reads. */
    private cache: LruCache<LoroDoc>;
    /** The local Loro PeerID string. */
    private mainPeerId: string | null = null;
    /** Whether the service has completed initialization. */
    private initialized = false;
    /** Map of active debounced save functions per nodeId. */
    private saveDebouncers: Map<string, any> = new Map();

    constructor(
        private app: App,
        private settings: P2PSettings,
        public events: Events,
        private storage: IDocStorage & IMetadataStorage & { initialize(): Promise<void>; destroy(): Promise<void>; clear(): Promise<void> }
    ) {
        // Lightweight constructor - only setup RAM data structures
        this.cache = new LruCache<LoroDoc>({
            maxSize: this.settings.maxLruNoteDocs || 30,
            onEvict: async (id, doc) => {
                try {
                    logger.debug(`[DocRepo] Evicting ${id} to persistent storage`);
                    await this.flushSnapshot(id, doc, true);
                } catch (err) {
                    logger.error(`[DocRepo] Eviction failed for ${id}:`, err);
                }
            }
        });
    }

    /**
     * Bootstraps the service and underlying IndexedDB storage.
     */
    async initialize() {
        if (this.initialized) return;
        await this.storage.initialize();
        this.initialized = true;
        logger.info('[DocRepo] Initialized with storage backend');
    }

    /**
     * Sets the local PeerID used for new CRDT operations.
     */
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
                snapshot = await this.storage.load(nodeId);
            } catch (err) {
                logger.error(`[DocRepo] Persistent storage read failed for ${nodeId}`, err);
            }
        }

        // 3. Create Doc
        const doc = new LoroDoc();
        this.configureDoc(doc);

        if (snapshot) {
            try {
                doc.import(snapshot);
            } catch (e) {
                logger.error(`[DocRepo] Failed to import snapshot for ${nodeId}`, e);
            }
        }

        // 4. Subscribe to Updates
        this.subscribeToDoc(nodeId, doc);

        // 5. Add to RAM Cache
        this.cache.put(nodeId, doc);

        return doc;
    }

    private subscribeToDoc(nodeId: string, doc: LoroDoc) {
        doc.subscribeLocalUpdates(update => {
            if (this.settings.enableDebugLogs) {
                try {
                    const summary = this.summarizeUpdate(update);
                    if (summary.changeCount > 0) {
                        logger.info(`[DocRepo] [n-upd] SENDING update for ${nodeId.substring(0, 8)}:`, summary);
                    }
                } catch (e) { }
            }
            
            this.events.trigger('note:local-update', nodeId, update);
            this.events.trigger('loro:history-updated');
            this.scheduleSave(nodeId, doc);
        });
 
        doc.subscribe(event => {
            if (event.by === 'import') {
                this.events.trigger('loro:history-updated');
                this.scheduleSave(nodeId, doc);
            }
        });
    }

    private summarizeUpdate(update: Uint8Array): any {
        try {
            const tempDoc = new LoroDoc();
            tempDoc.import(update);
            const json = tempDoc.exportJsonUpdates();
            const ops = json.changes.flatMap(c => c.ops.map(op => ({
                container: op.container,
                ...op.content
            })));
            return {
                bytes: update.length,
                changeCount: json.changes.length,
                ops: ops.length > 0 ? ops : undefined,
                text: tempDoc.getText('text').toString() || undefined
            };
        } catch (e) {
            return { bytes: update.length, error: 'Decode failed' };
        }
    }

    private configureDoc(doc: LoroDoc) {
        doc.setRecordTimestamp(true);
        if (this.mainPeerId) {
            try {
                // @ts-ignore - setPeerId is available in modern Loro-WASM
                if ((doc as any).setPeerId) (doc as any).setPeerId(this.mainPeerId);
                else if ((doc as any).set_peer_id) (doc as any).set_peer_id(this.mainPeerId);
            } catch (e) {
                logger.warn('[DocRepo] Could not set stable PeerID on note doc', e);
            }
        }
    }

    /**
     * Aggressive Replication: Store a blob received from the network
     * directly into persistent storage without necessarily loading it into RAM.
     */
    async storeExternalSnapshot(hash: string, data: Uint8Array) {
        try {
            await this.storage.save(hash, data);
            logger.info(`[DocRepo] Replicating blob ${hash.substring(0, 8)} to persistence`);
        } catch (err) {
            logger.error(`[DocRepo] Failed to store external snapshot ${hash}`, err);
        }
    }

    async getStoredSnapshot(hash: string): Promise<Uint8Array | undefined> {
        return this.storage.load(hash);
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
            logger.error(`[DocRepo] Failed to import remote update for ${nodeId}`, e);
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
        logger.info('[DocRepo] All persistent and RAM note blobs cleared');
    }

    async flushSnapshot(nodeId: string, doc: LoroDoc, force: boolean = false) {
        try {
            const snapshot = doc.export({ mode: 'snapshot' });
            await this.storage.save(nodeId, snapshot);
            logger.debug(`[DocRepo] Saved snapshot for ${nodeId.substring(0, 8)} (${snapshot.byteLength} bytes)`);
            if (force) {
                const debouncer = this.saveDebouncers.get(nodeId);
                if (debouncer) {
                    debouncer.cancel();
                    this.saveDebouncers.delete(nodeId);
                }
            }
        } catch (err) {
            logger.error(`[DocRepo] Flush failed for ${nodeId}`, err);
        }
    }

    /**
     * Returns the binary encoded Version Vector for a specific note's CRDT.
     * Used for proactive handshaking.
     * 
     * OPTIMIZATION: Attempts to retrieve the cached Version Vector from 
     * IMetadataStorage first to avoid loading and deserializing the full 
     * CRDT snapshot from disk.
     */
    public async getVV(nodeId: string): Promise<Uint8Array> {
        const meta = await this.storage.getNoteMeta(nodeId);
        if (meta && meta.versionVector) {
            return meta.versionVector;
        }
        const doc = await this.getDoc(nodeId);
        return doc.version().encode();
    }

    /**
     * Retrieves the local metadata for a note from IndexedDB.
     * @param nodeId - The Loro tree node ID string.
     * @returns The NoteLocalMeta, or undefined if not persisted yet.
     */
    public async getNoteMeta(nodeId: string): Promise<NoteLocalMeta | undefined> {
        return this.storage.getNoteMeta(nodeId);
    }

    /**
     * Builds a compact manifest of all known notes for the handshake protocol.
     * Returns a Map of nodeId → NoteLocalMeta for all notes in IndexedDB.
     * This is the payload sent in the `n-manifest` message on peer join.
     *
     * @returns A Map of nodeId → NoteLocalMeta.
     */
    public async buildManifest(): Promise<Record<string, NoteLocalMeta>> {
        const all = await this.storage.getAllNoteMeta();
        return Object.fromEntries(all);
    }

    /**
     * Removes local metadata for a deleted note.
     * Called when a node is deleted from the Loro tree.
     * @param nodeId - The Loro tree node ID string.
     */
    public async deleteNoteMeta(nodeId: string): Promise<void> {
        await this.storage.deleteNoteMeta(nodeId);
    }

    public async garbageCollect(activeIds: Set<string>): Promise<void> {
        logger.info('[DocRepo] Starting Garbage Collection...');
        const allMeta = await this.storage.getAllNoteMeta();
        let purgedCount = 0;

        for (const [nodeId, _] of allMeta) {
            if (!activeIds.has(nodeId)) {
                await this.storage.remove(nodeId);
                await this.storage.deleteNoteMeta(nodeId);
                purgedCount++;
            }
        }

        logger.info(`[DocRepo] GC Complete. Purged ${purgedCount} unreferenced blobs.`);
    }

    /**
     * Replaces a note's LoroDoc entirely with a canonical snapshot.
     * Used during "Adopt Frontiers" to converge divergent histories
     * when the text content is identical.
     *
     * This is a destructive operation — the existing doc's history is discarded.
     * Only call this when you have verified that the content hasn't changed
     * via the hash guard.
     *
     * @param nodeId - The Loro tree node ID string.
     * @param snapshot - The canonical LoroDoc snapshot bytes.
     */
    public async replaceDoc(nodeId: string, snapshot: Uint8Array): Promise<void> {
        // 1. Create fresh doc from snapshot
        const freshDoc = new LoroDoc();
        this.configureDoc(freshDoc);
        freshDoc.import(snapshot);
        freshDoc.commit();

        // 2. Cleanup old doc if in RAM
        const oldDoc = this.cache.get(nodeId);
        if (oldDoc) {
            oldDoc.detach();
        }

        // 3. Update RAM Cache
        this.cache.put(nodeId, freshDoc);

        // 4. Persist the new snapshot and metadata
        // Note: we flush immediately (force=true) to ensure persistence for the handshake
        await this.flushSnapshot(nodeId, freshDoc, true);
        await this.persistNoteMeta(nodeId, freshDoc);

        // 5. Re-subscribe to changes
        this.subscribeToDoc(nodeId, freshDoc);

        logger.info(`[DocRepo] Replaced doc for ${nodeId} with canonical snapshot`);
    }

    /**
     * Computes and persists the local metadata (hash, frontiers) for a note.
     * This metadata is stored in IndexedDB only — never in the root LoroDoc.
     *
     * @param nodeId - The Loro tree node ID string.
     * @param doc - The note's LoroDoc instance.
     */
    private async persistNoteMeta(nodeId: string, doc: LoroDoc): Promise<void> {
        try {
            const content = doc.getText('text').toString();
            // Hash the text content for semantic equality check
            const hashBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
            const hash = Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');

            // Encode frontiers for divergence detection
            const frontiers = encodeFrontiers(doc.frontiers());
            // Encode version vector for fast delta sync (Handshake Performance Optimization)
            const versionVector = doc.version().encode();

            await this.storage.putNoteMeta(nodeId, {
                hash,
                frontiers,
                versionVector,
                lastModified: Date.now()
            });
        } catch (err) {
            logger.error(`[DocRepo] Failed to persist note meta for ${nodeId}`, err);
        }
    }

    private scheduleSave(nodeId: string, doc: LoroDoc) {
        let debouncer = this.saveDebouncers.get(nodeId);
        if (!debouncer) {
            debouncer = debounce(async () => {
                await this.flushSnapshot(nodeId, doc);
                // Persist local metadata for manifest handshake
                await this.persistNoteMeta(nodeId, doc);
                this.saveDebouncers.delete(nodeId);
            }, 2000, true);
            this.saveDebouncers.set(nodeId, debouncer);
        }
        debouncer();
    }

    public async flushAll() {
        logger.info(`[DocRepo] Flushing all ${this.saveDebouncers.size} pending note snapshots...`);
        const promises: Promise<void>[] = [];

        // Use the cache to find all active docs that have pending debouncers
        for (const nodeId of Array.from(this.saveDebouncers.keys())) {
            const doc = this.cache.get(nodeId);
            if (doc) {
                promises.push((async () => {
                    await this.flushSnapshot(nodeId, doc, true);
                    await this.persistNoteMeta(nodeId, doc);
                })());
            }
        }

        await Promise.all(promises);
        logger.info('[DocRepo] Flush all complete');
    }

    async destroy() {
        await this.flushAll();
        this.cache.forEach(doc => doc.detach());
        this.cache.clear();
        await this.storage.destroy();
    }
}

