import { App, Notice, TAbstractFile, Events, Plugin, debounce } from 'obsidian';
import { LoroDoc, LoroTree, LoroMap, EphemeralStore, LoroTreeNode } from 'loro-crdt';
import { logger } from '../../utils/logger';
import { P2PSettings } from '../../settings';
import { PeerInfo } from '../interfaces/p2p-types';
import { ISyncableDocument, ITreeIndexService } from '../interfaces';
import { IDocStorage } from '../interfaces/storage';


// Sub-services
import { LoroCore } from './loro-core';
import { VaultReconciler } from '../reconciler/vault-reconciler.service';
import { PresenceService } from './presence.service';
import { HistoryService } from './history.service';
import { ConflictResolver } from './conflict-resolver';
import { DEV_CONFIG } from '../../dev-config';
import { LoroIdentityManager } from './loro-identity-manager';

export class LoroService {
    // Core Components (Proxied from LoroCore)
    public get syncableDoc(): ISyncableDocument { return this.reconciler.doc; }
    public get doc(): LoroDoc { return this.core?.doc; }

    /**
     * Triggers a metadata hash refresh for a specific node.
     * This ensures the root registry hash matches the current merged CRDT content.
     */
    public async refreshMetadataHash(nodeId: string): Promise<void> {
        await this.reconciler.doc.refreshMetadataHash(nodeId);
    }
    public get tree(): LoroTree { return this.core?.tree; }
    public get presenceMap(): LoroMap { return this.core?.presenceMap; }
    public get vaultRegistry(): LoroMap { return this.core?.vaultRegistry; }
    public get ephemeral(): EphemeralStore { return this.core?.ephemeral; }

    // Sub-service instances are now injected
    private registryDebouncer: any;
    private readonly ROOT_DOC_ID = '__root_vault_state__';

    public initialized: boolean = false;


    /** Tracks the currently-running reconciliation pass. Null when idle. */
    private pendingReconcile: Promise<void> | null = null;
    /** Flag: when true, a trailing reconciliation pass will run after the current one finishes. */
    private reconcileQueued: boolean = false;
    /** Function handle to unsubscribe from Loro document changes. */
    private unsubscribe?: () => void;

    constructor(
        private app: App,
        private plugin: Plugin,
        private settings: P2PSettings,
        public events: Events,
        private core: LoroCore,
        private reconciler: VaultReconciler,
        private treeIndex: ITreeIndexService,
        private conflict: ConflictResolver,
        private presence: PresenceService,
        private history: HistoryService,
        private storage: IDocStorage
    ) {
    }


    /**
     * Initializes the Loro CRDT sub-services (Core, Presence, Sync Layer).
     * This is called during Phase 2 of the bootstrapper.
     * 
     * @param loro The loaded loro-crdt library.
     * @param noteBlob The repository managing individual note documents.
     */
    public async initializeSubServices(loro: any, noteBlob: any) {
        if (this.initialized) return;

        try {
            logger.info('[LoroService] Initializing modular sync engine with stable identity...');
            
            // 0. Fetch or generate stable identity from localStorage
            const peerId = LoroIdentityManager.getOrCreatePeerId();
            const stableDeviceName = LoroIdentityManager.getOrCreateDeviceName(this.settings.deviceName);

            // 1. Initialize Core CRDTs with stable Peer ID
            await this.core.initialize(loro, peerId);
            
            // 2. Set the peer ID for individual note documents
            if (noteBlob && noteBlob.setMainPeerId) {
                noteBlob.setMainPeerId(peerId);
            }

            // 3. Ensure presence is set as early as possible using stable device name
            this.presence.updatePresence({
                name: stableDeviceName,
                color: this.settings.userColor,
            });

            this.initialized = true;

            logger.info(`[LoroService] Modular engine ready (Peer ID: ${peerId}, Name: ${stableDeviceName})`);
        } catch (err) {
            logger.error('Failed to initialize LoroService', err);
            throw err;
        }
    }

    /**
     * Activates reactive CRDT subscriptions. 
     * When local changes occur, it triggers network broadcasts.
     * When remote changes arrive, it triggers disk reconciliation (applyToDisk).
     */
    public startSyncSubscriptions() {
        if (this.unsubscribe) this.unsubscribe();
        
        this.unsubscribe = this.doc.subscribe(event => {
            if (event.by === 'local') {
                logger.debug('[LoroService] CRDT local event -> broadcasting + scheduling reconcile');
                this.events.trigger('loro:local-update', this.exportUpdate());
            } else {
                logger.debug('[LoroService] CRDT remote event -> scheduling reconcile');
            }
            this.requestReconcile();
            this.scheduleRegistrySave();
            this.events.trigger('loro:history-updated');
        });
    }

    // --- Facade Methods ---
    
    /**
     * Requests a CRDT → Disk reconciliation pass.
     * 
     * Uses a coalescing queue pattern instead of a debounce timer:
     * - If no reconciliation is running, starts one immediately (zero latency).
     * - If one is already running, sets a flag to run one more pass after it completes.
     * - At most 2 passes run per burst (current + 1 trailing), regardless of event count.
     * 
     * This is the ONLY entry point for disk reconciliation. All callers
     * (doc.subscribe, SyncOrchestrator, ConflictResolver) must go through this method.
     */
    public requestReconcile(): void {
        if (this.pendingReconcile) {
            this.reconcileQueued = true;
            return;
        }

        this.pendingReconcile = this.doReconcile().finally(() => {
            this.pendingReconcile = null;
            if (this.reconcileQueued) {
                this.reconcileQueued = false;
                this.requestReconcile();
            } else {
                // Reconciliation settled - notify listeners
                this.notifySyncComplete();
            }
        });
    }

    /**
     * Executes a single reconciliation pass. Only called by requestReconcile().
     * This method does NOT run ConflictResolver — that is handled exclusively
     * by SyncOrchestrator.scheduleConflictResolution() (5s post-sync timer).
     */
    private async doReconcile(): Promise<void> {
        try {
            await this.reconciler.applyToDisk();
        } catch (err) {
            logger.error('[LoroService] Reconciliation failed', err);
        }
    }

    /**
     * Directly reconciles the CRDT state with the local Obsidian vault.
     * 
     * This is a synchronous (non-queued) entry point for callers that need
     * to await completion, such as checkout/checkoutToLatest.
     * For event-driven reconciliation, use requestReconcile() instead.
     * 
     * NOTE: This method intentionally does NOT run ConflictResolver.
     * Conflict resolution is handled exclusively by SyncOrchestrator's
     * 5-second post-sync timer to avoid WASM panics during event cascades.
     */
    public async applyToDisk(): Promise<void> {
        try {
            await this.reconciler.applyToDisk();
            this.notifySyncComplete();
        } catch (err) {
            logger.error('[LoroService] Failed to apply to disk', err);
        }
    }

    /**
     * Indicates if the current CRDT operation originated from a remote peer.
     * Used to prevent infinite feedback loops during disk reconciliation.
     */
    public get isRemoteUpdate(): boolean { return false; } // Handled by Watcher echo suppression now
    public set isRemoteUpdate(val: boolean) { }

    /**
     * Proxied call to export a binary delta update for the main document.
     */
    exportUpdate() { return this.core.exportUpdate(); }

    /**
     * Proxied call to import a remote binary update.
     */
    importUpdate(update: Uint8Array) { 
        try {
            this.core.importUpdate(update); 
            this.requestReconcile();
        } catch (err) {
            logger.error('[LoroService] Failed to import remote update (possible corruption)', err);
        }
    }

    /**
     * Proxied call to import a full document snapshot.
     */
    importSnapshot(snapshot: Uint8Array) {
        try {
            this.core.importSnapshot(snapshot);
            this.requestReconcile();
        } catch (err) {
            logger.error('[LoroService] Failed to import remote snapshot (possible corruption)', err);
        }
    }

    /**
     * Proxied call to export a full document snapshot.
     */
    exportSnapshot() { return this.core.exportSnapshot(); }

    /**
     * Updates the local peer's presence information (name, color).
     */
    updatePresence(data: any) { this.presence.updatePresence(data); }

    /**
     * Updates networking metadata (IPs, Host status) for discovery purposes.
     */
    setLocalNetworkMetadata(ips: string[], isHost: boolean, port?: number) {
        this.presence.setLocalNetworkMetadata(ips, isHost, port);
    }

    /**
     * Re-hydrates the Loro document from IndexedDB storage.
     * 
     * @returns True if the snapshot was successfully loaded.
     */
    async loadRegistrySnapshot(): Promise<boolean> {
        try {
            const data = await this.storage.load(this.ROOT_DOC_ID);
            if (data && data.byteLength > 0) {
                this.core.importSnapshot(new Uint8Array(data));
                logger.info(`[LoroService] Successfully re-hydrated registry from IndexedDB`);
                
                // Log the structure of the hydrated document
                try {
                    logger.debug(`[LoroService] Hydrated CRDT Tree Structure:\n${this.core.dumpTree()}`);
                    logger.debug(`[LoroService] Hydrated CRDT JSON State:\n${JSON.stringify(this.core.doc.toJSON(), null, 2)}`);
                } catch (e) {
                    logger.warn(`[LoroService] Could not dump hydrated state structure: ${e.message}`);
                }
                
                return true;
            }
            logger.info(`[LoroService] No registry found in IndexedDB. Initializing genesis state.`);
            await this.flushRegistry();
            return false;
        } catch (err) {
            logger.error('[LoroService] Registry re-hydration fail', err);
            return false;
        }
    }


    /**
     * Schedules a debounced save of the CRDT document to the local `.loro` file.
     */
    private scheduleRegistrySave() {
        if (!this.registryDebouncer) {
            const debounceMs = DEV_CONFIG.syncPipeline.registrySaveDebounceMs || 5000;
            this.registryDebouncer = debounce(async () => {
                await this.flushRegistry();
            }, debounceMs, true);
        }
        this.registryDebouncer();
    }

    /**
     * Immediately persists the current CRDT state to IndexedDB.
     */
    public async flushRegistry() {
        try {
            if (this.registryDebouncer) this.registryDebouncer.cancel();
            const snapshot = this.core.exportSnapshot();
            await this.storage.save(this.ROOT_DOC_ID, new Uint8Array(snapshot));
            logger.debug(`[LoroService] Saved registry snapshot (${snapshot.byteLength} bytes) to IndexedDB`);
        } catch (err) {
            logger.error('[LoroService] Registry save failed', err);
        }
    }



    // History

    /** Returns the full edit history of the document. */
    getHistory(doc?: any) { return this.history.getHistory(doc); }
    getCollatedHistory(doc?: any) { return this.history.getCollatedHistory(doc); }
    /** Computes a semantic diff between two frontiers (version vectors). */
    getDiff(from: any[], to: any[], doc?: any) { return this.history.getDiff(from, to, doc); }
    /** Returns true if the document view is currently "Time Traveled" (detached from latest). */
    getIsDetached(doc?: any) { return this.history.getIsDetached(doc); }
    /** Proxy for main doc isDetached. */
    get isDetached() { return this.history.isDetached; }
    /** Checks out the document to a specific point in time and reconciles the disk. */
    async checkout(frontiers: any[], doc?: any) {
        await this.history.checkout(frontiers, doc);
        if (!doc || doc === this.core.doc) await this.applyToDisk();
    }
    /** Returns the document to its latest version and reconciles the disk. */
    async checkoutToLatest(doc?: any) {
        await this.history.checkoutToLatest(doc);
        if (!doc || doc === this.core.doc) await this.applyToDisk();
    }

    /** Retrieves the text content of a specific note at a given point in time. */
    getContentAt(nodeId: string, frontiers: any[], doc?: any) {
        return this.history.getContentAt(nodeId, frontiers, doc);
    }

    /** Updates the text content of a specific note in the CRDT. */
    async setText(nodeId: string, content: string, message?: string) {
        await this.syncableDoc.setText(nodeId, content, message);
        // After updating the CRDT, we should push to disk
        // Passing the nodeId ensures a targeted, fast reconciliation instead of a full vault scan.
        await this.reconciler.applyToDisk(nodeId);
    }

    // Tree Mapping

    /** Returns the full vault path (e.g. 'Folder/Note.md') for a given Loro Node ID. */
    getPath(nodeId: string) { return this.reconciler.getPath(nodeId); }
    /** Retrieves a Loro Node ID based on a vault path. */
    public getIDByPath(path: string) { 
        return this.treeIndex.getIDByPath(path); 
    }

    /**
     * Checks if a node ID exists and is materialized in the structural CRDT.
     */
    public isNodeMaterialized(nodeId: string): boolean {
        if (!this.tree) return false;
        // Check if node exists in registry and has metadata (materialized)
        return this.vaultRegistry.get(nodeId) !== undefined;
    }

    /**
     * Returns a map of all paths to their respective NodeIDs.
     * Used by S3SyncService for snapshotting.
     */
    public getAllNodePaths(): Map<string, string> {
        const map = new Map<string, string>();
        // Using a hack to access private maps for now, or I should have added it to interface
        const allPaths = (this.treeIndex as any).pathToId ? Array.from((this.treeIndex as any).pathToId.keys()) : [];
        for (const path of allPaths as string[]) {
            const id = this.treeIndex.getIDByPath(path);
            if (id) map.set(path, id);
        }
        return map;
    }

    // Disk/Sync

    /** Ensures a node exists in the Loro tree for a specific path. Used during local vault audits. */
    getOrCreateNode(path: string, isFolder: boolean) {
        return this.reconciler.getOrCreateNode(path, isFolder);
    }

    /**
     * Handles manual file renames by updating the Loro CRDT state.
     */
    public async handleLocalRename(oldPath: string, newPath: string) {
        await this.reconciler.handleLocalEvent({
            type: 'rename',
            path: newPath,
            oldPath: oldPath,
            isFolder: false
        });
    }
    
    /** Trigger a reconciliation scan to apply remote CRDT changes to the local file system. */
    // Moved to async implementation above

    /**
     * Performs a full-vault scan and builds the initial Loro tree from scratch.
     * Only used on the very first boot of the plugin.
     */
    async bootstrapGenesisVault() {
        return this.reconciler.bootstrap();
    }

    /**
     * Compares the Loro tree against the disk and reconciles discrepancies.
     * Proactively saves the state to disk after completion to ensure offline changes are persisted.
     */
    async auditDisk() {
        if (this.reconciler) {
            await this.reconciler.auditDisk();
            await this.flushRegistry();
        }
    }

    /**
     * Orchestrates a "Master Wipe": Clears IndexedDB, local .loro files, 
     * and performs a fresh Genesis scan of the vault.
     */
    async fullReset(noteBlob: any, fileTransfer: any) {
        logger.warn('[LoroService] Orchestrating Master Reset (Metadata + IndexedDB)...');

        // 1. Wipe Persistent Caches (IndexedDB)
        if (noteBlob) await noteBlob.clearAll();
        if (fileTransfer) await fileTransfer.fullReset();

        // 2. Factory Reset the CRDT Metadata
        this.core.reset();

        // 3. Re-initialize subscriptions for the new document
        this.startSyncSubscriptions();

        // 4. Re-discover all local vault files to build the new tree
        await this.reconciler.bootstrap();

        // 5. Notify network of the new state (genesis)
        this.events.trigger('loro:doc-replaced', this.core);
        this.events.trigger('loro:local-update', this.exportUpdate());

        // 6. Proactively save the new genesis state to disk
        await this.flushRegistry();

        new Notice('P2P Master Reset: Sync history and IndexedDB cleared.');
    }

    /**
     * Forces a one-time synchronization of all Markdown files in the vault into the Loro document.
     */
    async syncLocalToLoro() {
        const files = this.app.vault.getMarkdownFiles();
        for (const file of files) {
            const content = await this.app.vault.read(file);
            const nodeId = await this.reconciler.getOrCreateNode(file.path, false);
            if (nodeId) {
                await (this.reconciler as any).doc.setText(nodeId, content);
            }
        }
        this.doc.commit({ timestamp: Date.now() / 1000 });
    }

    /**
     * Computes statistics about the current sync state (nodes, assets, size).
     * 
     * @param peersCount Number of connected peers for display.
     */
    getSyncMetrics(peersCount: number) {
        if (!this.doc || !this.vaultRegistry) return null;

        let totalNodes = 0, notes = 0, assets = 0;

        // Optimized Registry Scan
        const entries = this.vaultRegistry.entries();
        for (const [id, meta] of entries) {
            totalNodes++;
            const m = meta as any;
            if (m.hash) {
                const isMd = (m.filename || '').endsWith('.md');
                if (isMd) {
                    notes++;
                } else assets++;
            }
        }

        return {
            mainDocSize: this.exportUpdate().byteLength,
            totalNodes, 
            notes, 
            assets,
            peersCount,
            isDetached: this.isDetached
        };
    }

    get peerIdStr() { return this.core.peerIdStr; }
    get peerId() { return this.core.peerIdStr; }

    public onPeersUpdated: () => void = () => {};
    
    /**
     * Call this when peers are updated to trigger UI refreshes
     */
    refreshPeerList(peers: PeerInfo[]) {
        this.events.trigger('loro:peers-updated', peers);
        this.onPeersUpdated();
    }

    /** Notifies listeners that a full sync cycle has completed. */
    notifySyncComplete() {
        logger.debug('[LoroService] Sync session complete -> triggering event bus');
        this.events.trigger('loro:sync-session-complete');
    }

    /**
     * Generates a hierarchical debug string representing the current Loro Tree.
     * Useful for troubleshooting metadata desyncs.
     */
    dumpTree() {
        return this.core.dumpTree();
    }
    /**
     * Releases all sync engine resources.
     */
    public async destroy(): Promise<void> {
        if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = undefined;
        }
        this.pendingReconcile = null;
        this.reconcileQueued = false;
        
        await this.flushRegistry();
        await this.reconciler.destroy();
        this.presence.destroy();
        this.core.destroy();
        this.initialized = false;
        
        logger.info('[LoroService] Destroyed');
    }
}
