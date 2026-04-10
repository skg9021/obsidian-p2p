import { App, Notice, TAbstractFile, Events, Plugin } from 'obsidian';
import { LoroDoc, LoroTree, LoroMap, EphemeralStore, LoroTreeNode } from 'loro-crdt';
import { logger } from './logger.service';
import { P2PSettings } from '../settings';
import { PeerInfo } from './p2p-types';
import { debounce } from 'obsidian';

// Sub-services
import { LoroCore } from './loro/loro-core';
import { TreeIndexService } from './loro/tree-index.service';
import { VaultSyncService } from './loro/vault-sync.service';
import { ConflictResolver } from './loro/conflict-resolver';
import { PresenceService } from './loro/presence.service';
import { HistoryService } from './loro/history.service';

export class LoroService {
    // Core Components (Proxied from LoroCore)
    public get doc(): LoroDoc { return this.core?.doc; }
    public get tree(): LoroTree { return this.core?.tree; }
    public get presenceMap(): LoroMap { return this.core?.presenceMap; }
    public get vaultRegistry(): LoroMap { return this.core?.vaultRegistry; }
    public get assetRegistry(): LoroMap { return this.core?.assetRegistry; }
    public get ephemeral(): EphemeralStore { return this.core?.ephemeral; }

    // Sub-service instances are now injected
    private registryDebouncer: any;
    private readonly STATE_FILE_PATH: string;

    public initialized: boolean = false;

    constructor(
        private app: App,
        private plugin: Plugin,
        private settings: P2PSettings,
        public events: Events,
        private core: LoroCore,
        private index: TreeIndexService,
        private sync: VaultSyncService,
        private conflict: ConflictResolver,
        private presence: PresenceService,
        private history: HistoryService,
        private noteReconciler: any // NoteReconciler
    ) {
        this.STATE_FILE_PATH = this.plugin.manifest.dir + '/vault-state.loro';
    }

    /**
     * Initializes the Loro CRDT sub-services (Core, Presence, Sync Layer).
     * This is called during Phase 2 of the bootstrapper.
     * 
     * @param loro The loaded loro-crdt library.
     */
    public async initializeSubServices(loro: any) {
        if (this.initialized) return;

        try {
            logger.info('[LoroService] Initializing modular sync engine...');
            
            // 1. Initialize Core CRDTs
            await this.core.initialize(loro);

            // 2. Ensure presence is set as early as possible
            this.presence.updatePresence({
                name: this.settings.deviceName,
                color: this.settings.userColor,
            });

            // 3. Initialize Sync Layer
            this.sync.initialize({ LoroText: loro.LoroText });

            this.initialized = true;

            logger.info('[LoroService] Modular engine ready');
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
        this.doc.subscribe(event => {
            if (event.by === 'local') {
                this.events.trigger('loro:local-update', this.exportUpdate());
                this.scheduleRegistrySave();
            } else {
                // Phase 1: Scan for divergent notes and request deltas.
                // This is fire-and-forget; applyToDisk will wait for these results via its gate.
                void this.noteReconciler.scanAndRequestMerges();

                this.sync.applyToDisk();
                this.scheduleRegistrySave();
            }
            this.events.trigger('loro:history-updated', this.getHistory(), this.isDetached, this.doc.frontiers());
        });
    }

    // --- Facade Methods ---

    /**
     * Indicates if the current CRDT operation originated from a remote peer.
     * Used to prevent infinite feedback loops during disk reconciliation.
     */
    public get isRemoteUpdate(): boolean { return this.sync?.isRemoteUpdate || false; }
    public set isRemoteUpdate(val: boolean) { if (this.sync) this.sync.isRemoteUpdate = val; }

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
        } catch (err) {
            logger.error('[LoroService] Failed to import remote update (possible corruption)', err);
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
     * Re-hydrates the Loro document from a local `.loro` binary file on disk.
     * 
     * @returns True if the file existed and was successfully loaded.
     */
    async loadRegistrySnapshot(): Promise<boolean> {
        try {
            const exists = await this.app.vault.adapter.exists(this.STATE_FILE_PATH);
            if (!exists) return false;

            const data = await this.app.vault.adapter.readBinary(this.STATE_FILE_PATH);
            if (data && data.byteLength > 0) {
                this.core.importSnapshot(new Uint8Array(data));
                logger.info(`[LoroService] Successfully re-hydrated registry from ${this.STATE_FILE_PATH}`);
                return true;
            }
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
            this.registryDebouncer = debounce(async () => {
                await this.flushRegistry();
            }, 5000, true);
        }
        this.registryDebouncer();
    }

    /**
     * Immediately persists the current CRDT state to the plugin folder.
     */
    public async flushRegistry() {
        try {
            if (this.registryDebouncer) this.registryDebouncer.cancel();
            const snapshot = this.core.exportSnapshot();
            await this.app.vault.adapter.writeBinary(this.STATE_FILE_PATH, snapshot.buffer as ArrayBuffer);
            logger.debug(`[LoroService] Saved registry snapshot (${snapshot.byteLength} bytes) to ${this.STATE_FILE_PATH}`);
        } catch (err) {
            logger.error('[LoroService] Registry save failed', err);
        }
    }

    /**
     * Performs a clean shutdown of all internal Loro handles.
     */
    destroy() {
        this.flushRegistry();
        this.core.destroy();
    }

    // History

    /** Returns the full edit history of the document. */
    getHistory(doc?: any) { return this.history.getHistory(doc); }
    /** Computes a semantic diff between two frontiers (version vectors). */
    getDiff(from: any[], to: any[], doc?: any) { return this.history.getDiff(from, to, doc); }
    /** Returns true if the document view is currently "Time Traveled" (detached from latest). */
    getIsDetached(doc?: any) { return this.history.getIsDetached(doc); }
    /** Proxy for main doc isDetached. */
    get isDetached() { return this.history.isDetached; }
    /** Checks out the document to a specific point in time and reconciles the disk. */
    async checkout(frontiers: any[], doc?: any) {
        await this.history.checkout(frontiers, doc);
        if (!doc || doc === this.core.doc) await this.sync.applyToDisk();
    }
    /** Returns the document to its latest version and reconciles the disk. */
    async checkoutToLatest(doc?: any) {
        await this.history.checkoutToLatest(doc);
        if (!doc || doc === this.core.doc) await this.sync.applyToDisk();
    }

    // Tree Mapping

    /** Returns the full vault path (e.g. 'Folder/Note.md') for a given Loro Node. */
    getPath(node: LoroTreeNode) { return this.index.getPath(node); }
    /** Retrieves a Loro Node ID based on a vault path. */
    getIDByPath(path: string) { return this.index.getIDByPath(path); }
    /** Returns a map of all cached path-to-ID mappings. */
    getAllNodePaths() { return this.index.getAllNodePaths(); }

    // Disk/Sync

    /** Ensures a node exists in the Loro tree for a specific path. Used during local vault audits. */
    getOrCreateNode(path: string, isFolder: boolean, hash?: string) {
        return this.sync.getOrCreateNode(path, isFolder, hash);
    }
    /** Updates the Loro Tree and Registry metadata when a file is renamed in Obsidian. */
    async handleLocalRename(oldPath: string, newPath: string) {
        return this.sync.handleLocalRename(oldPath, newPath);
    }
    /** Marks a node as deleted in the Loro tree when a file is removed from the vault. */
    async handleLocalDelete(path: string) {
        return this.sync.handleLocalDelete(path);
    }
    /** Updates a Markdown node's content when its file is modified locally. */
    async handleLocalModify(file: TAbstractFile) {
        return this.sync.handleLocalModify(file);
    }
    /** Trigger a reconciliation scan to apply remote CRDT changes to the local file system. */
    applyToDisk() { return this.sync.applyToDisk(); }

    /**
     * Performs a full-vault scan and builds the initial Loro tree from scratch.
     * Only used on the very first boot of the plugin.
     */
    async bootstrapGenesisVault() {
        return this.sync.bootstrapGenesisVault();
    }

    /**
     * Compares the Loro tree against the disk and reconciles discrepancies.
     */
    async auditDisk() {
        if (this.sync) await this.sync.auditDisk();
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
        await this.sync.bootstrapGenesisVault();

        // 5. Notify network of the new state (genesis)
        this.events.trigger('loro:doc-replaced', this.core.doc);
        this.events.trigger('loro:local-update', this.exportUpdate());

        new Notice('P2P Master Reset: Sync history and IndexedDB cleared.');
    }

    /**
     * Forces a one-time synchronization of all Markdown files in the vault into the Loro document.
     */
    async syncLocalToLoro() {
        const files = this.app.vault.getMarkdownFiles();
        for (const file of files) {
            const content = await this.app.vault.read(file);
            const node = this.getOrCreateNode(file.path, false);
            if (node) {
                const loroText = node.data.get('content') as any;
                if (loroText && loroText.toString() !== content) {
                    loroText.update(content);
                }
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
        if (!this.doc || !this.assetRegistry) return null;

        let totalNodes = 0, offloadedNotes = 0, inlineNotes = 0, assets = 0;

        // Optimized Registry Scan
        const entries = this.vaultRegistry.entries();
        for (const [id, meta] of entries) {
            totalNodes++;
            const m = meta as any;
            if (m.hash) {
                const isMd = (m.filename || '').endsWith('.md');
                if (isMd) {
                    offloadedNotes++;
                } else assets++;
            }
        }

        return {
            mainDocSize: this.exportUpdate().byteLength,
            totalNodes, offloadedNotes, inlineNotes, assets,
            peersCount,
            isDetached: this.isDetached
        };
    }

    get peerIdStr() { return this.core.peerIdStr; }
    get peerId() { return this.core.peerIdStr; }

    public onPeersUpdated: () => void = () => {};
    public onSyncComplete: () => void = () => {};
    
    /**
     * Call this when peers are updated to trigger UI refreshes
     */
    refreshPeerList(peers: PeerInfo[]) {
        this.events.trigger('loro:peers-updated', peers);
        this.onPeersUpdated();
    }

    /** Notifies listeners that a full sync cycle has completed. */
    notifySyncComplete() {
        this.onSyncComplete();
    }

    /**
     * Generates a hierarchical debug string representing the current Loro Tree.
     * Useful for troubleshooting metadata desyncs.
     */
    dumpTree() {
        if (!this.tree) {
            logger.debug("Tree not initialized")
            return 'Tree not initialized';
        }
        const lines: string[] = ['--- Loro Tree Structure ---'];
        const processNode = (node: LoroTreeNode, depth: number) => {
            const nodeId = LoroCore.stringifyID(node.id);
            const meta = this.vaultRegistry.get(nodeId) as any;

            const name = meta?.filename || 'unnamed';
            const type = meta?.type || 'unknown';
            const hash = meta?.hash || '';
            const indent = '  '.repeat(depth);

            let line = `${indent}${type === 'folder' ? '📁' : '📄'} ${name}`;
            if (hash) line += ` [hash: ${hash.substring(0, 8)}]`;
            line += ` (id: ${nodeId})`;
            if (node.isDeleted()) line += ' [DELETED]';

            lines.push(line);

            // Recurse into children
            const children = (node as any).children ? ((node as any).children() || []) : [];
            for (const child of children) {
                processNode(child, depth + 1);
            }
        };

        const roots = (this.tree as any).roots() || [];
        logger.debug("Processing Tree. Started");
        logger.debug("Current Tree:", this.tree);
        for (const root of roots) {
            processNode(root, 0);
        }
        logger.debug("Processed tree. Ouput:", lines.join('\n'))
        return lines.join('\n');
    }
}
