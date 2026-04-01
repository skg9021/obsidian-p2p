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

    // Sub-service instances
    private core: LoroCore;
    private index: TreeIndexService;
    private sync: VaultSyncService;
    private conflict: ConflictResolver;
    private presence: PresenceService;
    private history: HistoryService;
    private providerManager: any; // Injected later
    private registryDebouncer: any;
    private readonly STATE_FILE_PATH: string;

    private initialized: boolean = false;

    constructor(
        private app: App,
        private plugin: Plugin,
        private settings: P2PSettings,
        private events: Events
    ) {
        this.core = new LoroCore();
        this.presence = new PresenceService(this.core);
        this.index = new TreeIndexService(this.core, this.settings);
        this.conflict = new ConflictResolver(this.core, this.settings);
        this.history = new HistoryService(this.core, this.presence);
        this.STATE_FILE_PATH = this.plugin.manifest.dir + '/vault-state.loro';
    }

    async initialize(noteBlobService: any, providerManager: any) {
        if (this.initialized) return;
        this.providerManager = providerManager;



        try {
            logger.info('[LoroService] Initializing modular sync engine...');
            const loro = await import('loro-crdt') as any;
            if (typeof loro.initLoro === 'function') await loro.initLoro();

            // 1. Initialize Core CRDTs
            await this.core.initialize(loro);

            // 2. Ensure presence is set as early as possible for reconciliation logs
            this.updatePresence({
                name: this.settings.deviceName,
                color: this.settings.userColor,
            });

            // 2. Initialize Sync Layer (Still needs NoteBlob for disk I/O)
            this.sync = new VaultSyncService(
                this.app, this.plugin, this.settings, this.core, this.index,
                this.conflict, noteBlobService,
                { LoroText: loro.LoroText }
            );

            this.setupSubscriptions();
            this.initialized = true;

            logger.info('[LoroService] Modular engine ready');
        } catch (err) {
            logger.error('Failed to initialize LoroService', err);
            new Notice('Failed to initialize P2P Sync (Loro).');
            throw err;
        }
    }

    private setupSubscriptions() {
        this.doc.subscribe(event => {
            if (event.by === 'local') {
                this.events.trigger('loro:local-update', this.exportUpdate());
                this.scheduleRegistrySave();
            } else {
                this.sync.applyToDisk();
                this.scheduleRegistrySave();
            }
            this.events.trigger('loro:history-updated', this.getHistory(), this.isDetached, this.doc.frontiers());
        });
    }

    // --- Facade Methods ---

    public get isRemoteUpdate(): boolean { return this.sync?.isRemoteUpdate || false; }
    public set isRemoteUpdate(val: boolean) { if (this.sync) this.sync.isRemoteUpdate = val; }

    exportUpdate() { return this.core.exportUpdate(); }
    importUpdate(update: Uint8Array) { 
        try {
            this.core.importUpdate(update); 
        } catch (err) {
            logger.error('[LoroService] Failed to import remote update (possible corruption)', err);
        }
    }
    exportSnapshot() { return this.core.exportSnapshot(); }

    updatePresence(data: any) { this.presence.updatePresence(data); }
    setLocalNetworkMetadata(ips: string[], isHost: boolean, port?: number) {
        this.presence.setLocalNetworkMetadata(ips, isHost, port);
    }

    // Persistence (Binary .loro file in plugin folder)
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

    private scheduleRegistrySave() {
        if (!this.registryDebouncer) {
            this.registryDebouncer = debounce(async () => {
                await this.flushRegistry();
            }, 5000, true);
        }
        this.registryDebouncer();
    }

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

    destroy() {
        this.flushRegistry();
        this.core.destroy();
    }

    // History
    getHistory() { return this.history.getHistory(); }
    getDiff(from: any[], to: any[]) { return this.history.getDiff(from, to); }
    get isDetached() { return this.history.isDetached; }
    async checkout(frontiers: any[]) {
        await this.history.checkout(frontiers);
        await this.sync.applyToDisk();
    }
    async checkoutToLatest() {
        await this.history.checkoutToLatest();
        await this.sync.applyToDisk();
    }

    // Tree Mapping
    getPath(node: LoroTreeNode) { return this.index.getPath(node); }
    getIDByPath(path: string) { return this.index.getIDByPath(path); }
    getAllNodePaths() { return this.index.getAllNodePaths(); }

    // Disk/Sync
    getOrCreateNode(path: string, isFolder: boolean, hash?: string) {
        return this.sync.getOrCreateNode(path, isFolder, hash);
    }
    async handleLocalRename(oldPath: string, newPath: string) {
        return this.sync.handleLocalRename(oldPath, newPath);
    }
    async handleLocalDelete(path: string) {
        return this.sync.handleLocalDelete(path);
    }
    async handleLocalModify(file: TAbstractFile) {
        return this.sync.handleLocalModify(file);
    }
    applyToDisk() { return this.sync.applyToDisk(); }

    async bootstrapGenesisVault() {
        return this.sync.bootstrapGenesisVault();
    }

    async auditDisk() {
        if (this.sync) await this.sync.auditDisk();
    }

    async fullReset(noteBlob: any, fileTransfer: any) {
        logger.warn('[LoroService] Orchestrating Master Reset (Metadata + IndexedDB)...');

        // 1. Wipe Persistent Caches (IndexedDB)
        if (noteBlob) await noteBlob.clearAll();
        if (fileTransfer) await fileTransfer.fullReset();

        // 2. Factory Reset the CRDT Metadata
        this.core.reset();

        // 3. Re-initialize subscriptions for the new document
        this.setupSubscriptions();

        // 4. Re-discover all local vault files to build the new tree
        await this.sync.bootstrapGenesisVault();

        // 5. Notify network of the new state (genesis)
        this.events.trigger('loro:doc-replaced', this.core.doc);
        this.events.trigger('loro:local-update', this.exportUpdate());

        new Notice('P2P Master Reset: Sync history and IndexedDB cleared.');
    }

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

    getSyncDetails(fileTransfer: any) {
        const peers = this.providerManager.getPeers(); // Core network peers
        return {
            metrics: this.getSyncMetrics(peers.length),
            peers,
            transfers: fileTransfer.getActiveTransfers(),
            conflicts: fileTransfer.getConflicts()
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

    notifySyncComplete() {
        this.onSyncComplete();
    }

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
