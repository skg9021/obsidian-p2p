import type { LoroDoc, LoroTree, LoroText, LoroMap, LoroList, TreeID, LoroTreeNode, ContainerID, EphemeralStore } from 'loro-crdt';
import { logger } from './logger.service';
import { App, TFile, TAbstractFile, debounce, Notice, TFolder, FileSystemAdapter } from 'obsidian';
import { P2PSettings } from '../settings';
import { ProviderManager } from './provider-manager.service';
import { LocalStrategy } from './strategies/local-strategy';
import { MqttStrategy } from './strategies/mqtt-strategy';
import { PeerInfo } from './p2p-types';
import { NoteBlobService } from './note-blob.service';

// Declare classes for dynamic loading
let LoroDocClass: any;
let EphemeralStoreClass: any;
let LoroTextClass: any;
let VersionVectorClass: any;

export class LoroService {
    public doc!: LoroDoc;
    public tree!: LoroTree;
    public peerMetadataMap!: LoroMap;
    public ephemeral!: EphemeralStore;
    public providerManager: ProviderManager;
    public noteBlobService: NoteBlobService;
    public isRemoteUpdate: boolean = false;
    
    // Non-synced cache for fast path -> nodeId (string) lookup
    private localPathCache: Map<string, string> = new Map();
    private checkpointTimers: Map<string, any> = new Map();

    private broadcastLocalUpdate = debounce(() => {
        if (!this.doc) return;
        this.providerManager.broadcast(this.exportUpdate());
    }, 200, true);

    public onPeersUpdated: (peers: PeerInfo[]) => void = () => { };
    public onHistoryUpdated: (history: any[], isDetached: boolean, frontiers: any[]) => void = () => { };
    
    private initialized: boolean = false;

    constructor(private app: App, private settings: P2PSettings) {
        this.providerManager = new ProviderManager();
        this.providerManager.registerStrategy(new LocalStrategy());
        this.providerManager.registerStrategy(new MqttStrategy());
        
        this.providerManager.onPeersUpdated((peers: PeerInfo[]) => {
            if (this.settings.enableDebugLogs) logger.debug(`[P2P Loro] Peers updated: [${peers.map(p => `${p.id}(${p.source})`).join(', ')}]`);
            this.onPeersUpdated(peers);
        });

        this.noteBlobService = new NoteBlobService(this.app, this.settings);
    }

    async initialize() {
        if (this.initialized) return;
        
        try {
            this.log('Initializing Loro Doc and EphemeralStore...');
            const loro = await import('loro-crdt') as any;
            
            if (typeof loro.initLoro === 'function') {
                await loro.initLoro();
            }

            LoroDocClass = loro.LoroDoc;
            EphemeralStoreClass = loro.EphemeralStore;
            LoroTextClass = loro.LoroText;
            VersionVectorClass = loro.VersionVector;

            this.doc = new LoroDocClass();
            this.tree = this.doc.getTree('obsidian-vault');
            this.peerMetadataMap = this.doc.getMap('peer-metadata');
            
            this.ephemeral = new EphemeralStoreClass(30000);
            this.providerManager.initialize(this.doc, this.ephemeral);
            
            this.setupSubscriptions();
            
            await this.noteBlobService.initialize();
            this.noteBlobService.setMainPeerId(this.doc.peerIdStr);
            this.setupNoteSync();

            this.initialized = true;
            this.log('Loro initialized successfully');

            this.updatePresence({
                name: this.settings.deviceName,
                color: this.settings.userColor,
            });
        } catch (err) {
            logger.error('Failed to initialize LoroService', err);
            new Notice('Failed to initialize P2P Sync (Loro).');
            throw err;
        }
    }

    private setupSubscriptions() {
        this.doc.subscribe(event => {
            if (event.by === 'local') {
                this.broadcastLocalUpdate();
            } else {
                this.log(`Remote Loro Update received`);
                this.applyToDisk();
            }
            this.broadcastHistory();
        });
    }

    private setupNoteSync() {
        // 1. Handle local updates from notes -> Broadcast to providers
        this.noteBlobService.setOnLocalUpdate((nodeId, update) => {
            if (this.isRemoteUpdate) return;
            try {
                this.providerManager.getStrategies().forEach(strategy => {
                    if (strategy.provider) {
                        strategy.provider.broadcastNoteUpdate(nodeId, update);
                    }
                });
            } catch (e) {
                logger.error(`[LoroService] Failed to broadcast note update for ${nodeId}`, e);
            }
        });

        // 2. Handle remote updates from providers -> Import into NoteBlob
        this.providerManager.onPeersUpdated(() => {
            this.providerManager.getStrategies().forEach(strategy => {
                if (strategy.provider) {
                    strategy.provider.setNoteSyncCallbacks(
                        async (nodeId: string, update: Uint8Array) => {
                            try {
                                this.isRemoteUpdate = true;
                                await this.noteBlobService.importRemoteUpdate(nodeId, update);
                                this.isRemoteUpdate = false;
                                this.applyToDisk();
                            } catch (e) {
                                logger.error(`[LoroService] Failed to import remote note update for ${nodeId}`, e);
                            } finally {
                                this.isRemoteUpdate = false;
                            }
                        },
                        async (nodeId: string, remoteVV: Uint8Array, peerId: string) => {
                            try {
                                const noteDoc = await this.noteBlobService.getDoc(nodeId);
                                if (!noteDoc) return;
                                
                                // WASM Crash Fix: We MUST decode the VersionVector before passing to export()
                                const decodedVV = VersionVectorClass.decode(remoteVV);
                                const delta = noteDoc.export({ mode: 'update', from: decodedVV });
                                if (delta.length > 0 && strategy.provider) {
                                    strategy.provider.sendNoteSyncResponse(nodeId, delta, peerId);
                                }
                            } catch (e) {
                                logger.error(`[LoroService] Failed to handle note sync request for ${nodeId}`, e);
                            }
                        }
                    );
                }
            });
        });
    }


    exportUpdate(): Uint8Array {
        return this.doc.export({ mode: 'update' });
    }

    importUpdate(update: Uint8Array) {
        this.doc.import(update);
    }

    private log(msg: string, ...args: any[]) {
        if (this.settings.enableDebugLogs) logger.debug(`[P2P Loro] ${msg}`, ...args);
    }

    private broadcastHistory = debounce(() => {
        this.onHistoryUpdated(this.getHistory(), this.isDetached, this.doc.frontiers());
    }, 1000, true);

    updatePresence(data: any) {
        const myId = this.doc.peerIdStr;
        const current = (this.ephemeral.get(myId) || {}) as Record<string, any>;
        const updated = { ...current, ...data };
        this.ephemeral.set(myId, updated);

        if (data.name) {
            this.peerMetadataMap.set(myId, data.name);
            this.doc.commit();
        }
    }

    setLocalNetworkMetadata(ips: string[], isHost: boolean, port?: number) {
        this.updatePresence({
            ip: ips.length > 0 ? ips[0] : undefined,
            isHost: isHost,
            port: port,
        });
    }

    getPeers(): PeerInfo[] {
        return this.providerManager.getPeers();
    }

    refreshPeerList() {
        const peers = this.getPeers();
        this.onPeersUpdated(peers);
    }

    exportSnapshot(): Uint8Array {
        return this.doc.export({ mode: 'snapshot' });
    }

    destroy() {
        this.providerManager.destroy();
        this.ephemeral.destroy();
    }

    // ─── Time Travel & History ───────────────────────────────────────

    getHistory(): any[] {
        if (!this.doc) return [];
        const history: any[] = [];
        try {
            this.doc.travelChangeAncestors(this.doc.frontiers(), (change) => {
                let peerName = this.peerMetadataMap.get(change.peer) as string;
                if (!peerName) {
                    peerName = change.peer === this.doc.peerIdStr ? 'You' : `Unknown (#${change.peer.slice(0, 6)})`;
                }

                history.push({
                    peerId: change.peer,
                    peerName: peerName,
                    timestamp: (change.timestamp || Date.now() / 1000) * 1000, 
                    lamport: change.lamport,
                    message: change.message || 'Synchronized vault updates',
                    frontiers: [{ peer: change.peer, counter: change.counter }],
                    deps: change.deps 
                });
                return true; 
            });
        } catch (e) {
            logger.error('Failed to traverse history', e);
        }
        return history.sort((a,b) => b.timestamp - a.timestamp);
    }

    getDiff(fromFrontiers: any[], toFrontiers: any[]) {
        try {
            return this.doc.diff(fromFrontiers, toFrontiers, true);
        } catch (e) {
            logger.error('Failed to compute diff', e);
            return [];
        }
    }

    get isDetached(): boolean {
        // @ts-ignore
        return this.doc.isDetached ? this.doc.isDetached() : false;
    }

    async checkout(frontiers: any[]) {
        if (!frontiers || frontiers.length === 0) return;
        try {
            this.doc.checkout(frontiers);
            await this.applyToDisk();
            this.onPeersUpdated(this.providerManager.getPeers());
        } catch (e) {
            logger.error('Failed to checkout', e);
        }
    }

    async checkoutToLatest() {
        try {
            this.doc.checkoutToLatest();
            await this.applyToDisk();
            this.onPeersUpdated(this.providerManager.getPeers());
        } catch (e) {
            logger.error('Failed to return to latest', e);
        }
    }

    // ─── Vault ↔ Loro sync ───────────────────────────────────────

    public getPath(node: LoroTreeNode): string {
        const parts: string[] = [];
        let current: LoroTreeNode | undefined = node;
        while (current) {
            const name = current.data.get('name') as string;
            if (name) parts.unshift(name);
            current = current.parent();
        }
        return parts.join('/');
    }

    public getIDByPath(path: string): string | undefined {
        return this.localPathCache.get(path);
    }

    public getAllNodePaths(): Map<string, string> {
        return new Map(this.localPathCache);
    }

    public getOrCreateNode(path: string, isFolderArg: boolean, hash?: string): LoroTreeNode | undefined {
        if (!this.tree) return undefined;
        
        // 1. Try Cache First for performance
        const cachedId = this.localPathCache.get(path);
        let node: LoroTreeNode | undefined;

        if (cachedId) {
            node = this.tree.getNodeByID(cachedId as any);
        }

        // 2. Deep Search if Cache Cold (e.g., after restart before full scan)
        if (!node) {
            node = this.findNodeByPath(path);
            if (node) {
                this.localPathCache.set(path, node.id.toString());
            }
        }

        const isFolder = path.endsWith('/') || (!path.includes('.') && isFolderArg); 
        const name = path.split('/').pop() || 'unnamed';

        // 3. Create Node if still not found
        if (!node) {
            const parentPath = path.includes('/') ? path.substring(0, path.lastIndexOf('/')) : '';
            let parentId: string | undefined;

            if (parentPath) {
                const parentNode = this.getOrCreateNode(parentPath, true);
                parentId = parentNode?.id.toString();
            }

            node = this.tree.createNode((parentId as any) || undefined);
            const data = node.data;
            data.set('name', name);
            data.set('type', isFolder ? 'folder' : 'file');
            
            // Back-fill cache
            this.localPathCache.set(path, node.id.toString());
        }

        // 4. Update state
        const data = node.data;
        if (hash && data.get('hash') !== hash) {
            data.set('hash', hash);
        }

        // Only create LoroText for MD files if offloading is off, or folders/others don't need it.
        // Binary assets should NOT have a LoroText container as it causes blank file writes.
        if (!isFolder && !data.get('content')) {
            const isMd = path.toLowerCase().endsWith('.md');
            if (isMd && !this.settings.enableMdOffloading) {
                data.setContainer('content', new LoroTextClass());
            }
        }

        return node;
    }

    private findNodeByPath(path: string): LoroTreeNode | undefined {
        if (!this.tree) return undefined;
        const parts = path.split('/');
        
        const search = (nodes: any[], depth: number): LoroTreeNode | undefined => {
            const targetName = parts[depth];
            for (const node of nodes) {
                if (node.data.get('name') === targetName) {
                    if (depth === parts.length - 1) return node;
                    const children = node.children ? (node.children() || []) : [];
                    const found = search(children, depth + 1);
                    if (found) return found;
                }
            }
            return undefined;
        };

        const roots = (this.tree as any).roots() || [];
        return search(roots, 0);
    }

    public async handleLocalRename(oldPath: string, newPath: string) {
        const nodeId = this.localPathCache.get(oldPath);
        if (!nodeId) {
            // Fallback: If not in cache, find by walking (though rename should have it)
            const node = this.findNodeByPath(oldPath);
            if (!node) return this.getOrCreateNode(newPath, false);
            this.localPathCache.set(oldPath, node.id.toString());
        }

        const node = this.tree.getNodeByID(this.localPathCache.get(oldPath) as any);
        if (!node) return;

        const newParentPath = newPath.includes('/') ? newPath.substring(0, newPath.lastIndexOf('/')) : '';
        const newName = newPath.split('/').pop() || 'unnamed';
        
        let newParentId: string | undefined;
        if (newParentPath) {
            newParentId = this.getOrCreateNode(newParentPath, true)?.id.toString();
        }

        // Update Tree Position
        this.tree.move((node.id.toString() as any), (newParentId as any) || undefined);
        
        // Update Name metadata
        node.data.set('name', newName);

        // Update Caches
        this.localPathCache.delete(oldPath);
        this.localPathCache.set(newPath, node.id.toString());

        this.doc.commit({ timestamp: Date.now() / 1000 });
        logger.info(`[P2P Loro] Renamed node ${oldPath} -> ${newPath}`);
    }

    public async handleLocalDelete(path: string) {
        const nodeId = this.localPathCache.get(path);
        if (!nodeId) return;

        const node = this.tree.getNodeByID(nodeId as any);
        if (!node) return;

        this.tree.delete(nodeId as any);
        this.localPathCache.delete(path);
        this.doc.commit({ timestamp: Date.now() / 1000 });
        logger.info(`[P2P Loro] Deleted node ${path}`);
    }

    async handleLocalModify(file: TAbstractFile) {
        if (this.isRemoteUpdate) return;
        if (!(file instanceof TFile) || file.extension !== 'md') return;

        const content = await this.app.vault.read(file);
        const node = this.getOrCreateNode(file.path, false);
        if (!node) return;
        
        const data = node.data;

        if (this.settings.enableMdOffloading) {
            // --- MD Offloading logic ---
            const nodeId = node.id.toString();
            const noteDoc = await this.noteBlobService.getDoc(nodeId);
            const text = noteDoc.getText('text');
            
            if (text.toString() !== content) {
                text.update(content);
                noteDoc.commit();
                
                // Real-time sync is handled by the subscription in NoteBlobService
                // We just need to trigger a debounced checkpoint for the hash
                this.scheduleCheckpoint(node, noteDoc);
            }
        } else {
            // --- Legacy In-CRDT logic ---
            const loroText = data.get('content') as LoroText;
            if (loroText && loroText.toString() !== content) {
                loroText.update(content);
                this.doc.commit({ timestamp: Date.now() / 1000 });
            }
        }
    }

    applyToDisk = debounce(async () => {
        this.isRemoteUpdate = true;
        
        // 1. Deterministically resolve any name collisions in the Loro Doc itself
        // This ensures all peers agree on unique names before we touch the disk.
        await this.resolveSemanticConflicts();

        const seenPaths = new Set<string>();
        const pathToHash = new Map<string, string>(); // Track hash of the first node that claimed a path
        const newNodePathCache = new Map<string, string>();

        try {
            const processNode = async (node: LoroTreeNode, parentPath: string) => {
                const data = node.data;
                const type = data.get('type') as string || 'file';
                const originalName = data.get('name') as string || 'unnamed';
                const hash = data.get('hash') as string || '';
                
                let fullPath = parentPath ? `${parentPath}/${originalName}` : originalName;
                
                // Final safety check for collisions that might have escaped resolveSemanticConflicts
                if (seenPaths.has(fullPath)) {
                    logger.warn(`[P2P Loro] Unexpected path collision in applyToDisk for ${fullPath}. Skipping.`);
                    return; 
                }
                
                seenPaths.add(fullPath);
                pathToHash.set(fullPath, hash);
                newNodePathCache.set(fullPath, node.id.toString());

                if (type === 'file') {
                    // Safety: LoroService ONLY handles Markdown file content.
                    // Binary assets (.png, .jpg, etc) are handled by FileTransferService.
                    if (!fullPath.toLowerCase().endsWith('.md')) {
                        return;
                    }

                    let content = '';
                    const hash = data.get('hash') as string;

                    if (this.settings.enableMdOffloading) {
                        if (!hash) return; // Wait for hash to appear
                        const snapshot = await this.noteBlobService.loadFromDisk(hash);
                        if (snapshot) {
                            const noteDoc = await this.noteBlobService.getDoc(node.id.toString(), snapshot);
                            content = noteDoc.getText('text').toString();
                        } else {
                            // Blob missing - will be handled by FileTransferService background queue
                            this.log(`Blob missing for ${fullPath} (${hash.substring(0,8)}). Waiting for sync.`);
                            return; 
                        }
                    } else {
                        const loroText = data.get('content') as LoroText;
                        // Avoid writing blank files if loroText is missing or truly empty on a new file
                        if (!loroText) return;
                        content = loroText.toString();
                        if (content === '' && !this.app.vault.getAbstractFileByPath(fullPath)) {
                            // Defer creating a brand new file if it's currently empty (might be waiting for sync)
                            return; 
                        }
                    }

                    const file = this.app.vault.getAbstractFileByPath(fullPath);
                    
                    if (file instanceof TFile) {
                        const current = await this.app.vault.read(file);
                        if (current !== content && content !== '') {
                            await this.app.vault.modify(file, content);
                        }
                    } else if (!file) {
                        await this.ensureFolder(fullPath);
                        await this.app.vault.create(fullPath, content);
                    }
                } else if (type === 'folder') {
                    if (!this.app.vault.getAbstractFileByPath(fullPath)) {
                        await this.app.vault.createFolder(fullPath);
                    }
                    
                    // Recursive walk: children() is a method and can return undefined
                    const children = (node as any).children ? ((node as any).children() || []) : [];
                    for (const child of children) {
                        await processNode(child, fullPath);
                    }
                }
            };

            // Start traversal from roots
            const roots = (this.tree as any).roots() || [];
            for (const root of roots) {
                await processNode(root, '');
            }

            // Atomically update the local lookup cache
            this.localPathCache = newNodePathCache;

        } catch (e) {
            logger.error("Loro Sync Write Error", e);
        } finally {
            // Wait a small delay before clearing isRemoteUpdate to ensure Obsidian's events settle
            setTimeout(() => {
                this.isRemoteUpdate = false;
            }, 1000);
        }
    }, 1000, true);

    private scheduleCheckpoint(node: LoroTreeNode, noteDoc: LoroDoc) {
        const nodeId = node.id.toString();
        if (this.checkpointTimers.has(nodeId)) {
            clearTimeout(this.checkpointTimers.get(nodeId));
        }

        const timer = setTimeout(async () => {
            const snapshot = noteDoc.export({ mode: 'snapshot' });
            const hash = await this.noteBlobService.computeHash(snapshot);
            
            const data = node.data;
            if (data.get('hash') !== hash) {
                data.set('hash', hash);
                this.doc.commit({ timestamp: Date.now() / 1000 });
                await this.noteBlobService.storeExternalSnapshot(hash, snapshot);
                this.log(`Checkpoint saved for ${nodeId} (${hash.substring(0,8)})`);
            }
            this.checkpointTimers.delete(nodeId);
        }, 5000); // 5 second debounce for hash checkpoint

        this.checkpointTimers.set(nodeId, timer);
    }

    async syncLocalToLoro() {
        const files = this.app.vault.getMarkdownFiles();
        for (const file of files) {
            const content = await this.app.vault.read(file);
            const node = this.getOrCreateNode(file.path, false);
            if (node) {
                const loroText = node.data.get('content') as LoroText;
                if (loroText && loroText.toString() !== content) {
                    loroText.update(content);
                }
            }
        }
        this.doc.commit({ timestamp: Date.now() / 1000 });
    }

    async ensureFolder(path: string) {
        const parts = path.split('/');
        parts.pop();
        let current = '';
        for (const part of parts) {
            current = current ? `${current}/${part}` : part;
            if (!this.app.vault.getAbstractFileByPath(current)) await this.app.vault.createFolder(current);
        }
    }

    getSyncMetrics() {
        if (!this.doc || !this.tree) return null;

        let totalNodes = 0;
        let offloadedNotes = 0;
        let inlineNotes = 0;
        let assets = 0;

        const walk = (node: LoroTreeNode) => {
            totalNodes++;
            const data = node.data;
            const type = data.get('type');
            if (type === 'file') {
                const isMd = (data.get('name') as string || '').endsWith('.md');
                const hasHash = data.get('hash') !== undefined;
                const hasContent = data.get('content') !== undefined;

                if (isMd) {
                    if (hasHash && !hasContent) offloadedNotes++;
                    else inlineNotes++;
                } else {
                    assets++;
                }
            }
            const children = (node as any).children ? ((node as any).children() || []) : [];
            for (const child of children) walk(child);
        };

        const roots = (this.tree as any).roots() || [];
        for (const root of roots) walk(root);

        return {
            mainDocSize: this.doc.export({ mode: 'update' }).byteLength,
            totalNodes,
            offloadedNotes,
            inlineNotes,
            assets,
            peers: this.providerManager.getPeers().length,
            isDetached: this.isDetached
        };
    }

    get peerIdStr(): string {
        return this.doc.peerIdStr;
    }

    // Alias for compatibility
    get peerId(): string {
        return this.doc.peerIdStr;
    }

    /**
     * Recursively dumps the Loro Tree structure for debugging.
     */
    dumpTree(): string {
        if (!this.tree) return 'Tree not initialized';
        
        const lines: string[] = ['--- Loro Tree Structure ---'];
        
        const processNode = (node: LoroTreeNode, depth: number) => {
            const data = node.data;
            const name = data.get('name') || 'unnamed';
            const type = data.get('type') || 'unknown';
            const hash = (data.get('hash') as string) || '';
            const indent = '  '.repeat(depth);
            
            let line = `${indent}${type === 'folder' ? '📁' : '📄'} ${name}`;
            if (hash) line += ` [hash: ${hash.substring(0, 8)}]`;
            line += ` (${node.id})`;
            
            lines.push(line);
            
            const children = node.children ? (node.children() || []) : [];
            for (const child of children) {
                processNode(child, depth + 1);
            }
        };

        const roots = (this.tree as any).roots() || [];
        for (const root of roots) {
            processNode(root, 0);
        }
        
        return lines.join('\n');
    }
    /**
     * Deterministically resolves name collisions in the Loro Tree.
     * 1. Silent Deduplication: Merges nodes with the same name AND same hash.
     * 2. Friendly Renaming: Renames nodes with different hashes using device names.
     */
    private async resolveSemanticConflicts() {
        if (!this.tree) return;
        
        const processLevel = (nodes: LoroTreeNode[]) => {
            // --- Phase 1: Folder-Wide Silent Deduplication ---
            // We check EVERYTHING at this level. If two nodes have the same hash, 
            // they are the same file, even if they have different names right now 
            // (e.g. one is a conflict file we created earlier).
            const hashToWinner = new Map<string, LoroTreeNode>();
            
            // Sort nodes by TreeID for deterministic winner selection
            const sortedNodes = [...nodes].sort((a, b) => a.id.toString().localeCompare(b.id.toString()));
            const survivors: LoroTreeNode[] = [];

            for (const node of sortedNodes) {
                const hash = node.data.get('hash') as string;
                if (hash) {
                    if (hashToWinner.has(hash)) {
                        logger.info(`[P2P Loro] Healing sync: Merging identical files via hash ${hash.substring(0, 8)}`);
                        this.tree.delete(node.id.toString() as any);
                        continue; 
                    } else {
                        hashToWinner.set(hash, node);
                    }
                }
                survivors.push(node);
            }

            // --- Phase 2: Name Collision Grouping ---
            const nameGroups = new Map<string, LoroTreeNode[]>();
            for (const node of survivors) {
                const name = node.data.get('name') as string || 'unnamed';
                if (!nameGroups.has(name)) nameGroups.set(name, []);
                nameGroups.get(name)!.push(node);
            }

            for (const [name, group] of nameGroups.entries()) {
                // HASH-WAIT GUARD: Wait for all siblings to have hashes before renaming
                const allHashesReady = group.every(n => n.data.get('hash') !== undefined);
                if (!allHashesReady) {
                    logger.debug(`[P2P Loro] Deferring conflict resolution for ${name} - waiting for all hashes.`);
                    continue; 
                }

                if (group.length > 1) {
                    // Index 0 is the winner, keep its name.
                    for (let i = 1; i < group.length; i++) {
                        const node = group[i];
                        const nodeIdStr = node.id.toString();
                        const peerId = nodeIdStr.split(/[at:@]/)[0] || 'unknown'; // Handle various ID formats
                        const peerName = this.peerMetadataMap.get(peerId) as string || peerId.substring(0, 6);
                        
                        // Robust Extension Handling
                        const stripRegex = / \(Conflict - [^)]+\)/g;
                        const baseName = name.replace(stripRegex, '');
                        
                        const lastDot = baseName.lastIndexOf('.');
                        let nameWithoutExt = baseName;
                        let ext = '';
                        
                        if (lastDot !== -1 && lastDot > 0) { // Avoid splitting hidden files like ".gitignore"
                            nameWithoutExt = baseName.substring(0, lastDot);
                            ext = baseName.substring(lastDot);
                        }
                        
                        const newName = `${nameWithoutExt} (Conflict - ${peerName})${ext}`;
                        
                        if (node.data.get('name') !== newName) {
                            logger.warn(`[P2P Loro] Semantic conflict resolved: ${name} -> ${newName}`);
                            node.data.set('name', newName);
                        }
                    }
                }
                
                // Recurse into children of surviving nodes
                for (const node of survivors) {
                    const children = (node as any).children ? ((node as any).children() || []) : [];
                    if (children.length > 0) processLevel(children);
                }
            }
        };

        const roots = (this.tree as any).roots() || [];
        processLevel(roots);
        
        // Commit any meta renames or deletions
        this.doc.commit({ timestamp: Date.now() / 1000 });
    }
}
