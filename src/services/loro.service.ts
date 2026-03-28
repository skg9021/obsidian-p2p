import init, { LoroDoc, LoroTree, LoroText, LoroMap, LoroList, TreeID, LoroTreeNode, ContainerID, EphemeralStore } from 'loro-crdt';
import { logger } from './logger.service';
import { App, TFile, TAbstractFile, debounce, Notice, TFolder } from 'obsidian';
import { P2PSettings } from '../settings';
import { ProviderManager } from './provider-manager.service';
import { PeerInfo } from './p2p-types';

export class LoroService {
    doc: LoroDoc;
    tree: LoroTree;
    /** Map of path -> nodeId for fast lookups */
    pathMap: LoroMap;
    
    isRemoteUpdate: boolean = false;
    providerManager: ProviderManager;
    
    // Central EphemeralStore for presence
    public ephemeral: EphemeralStore;
    onPeersUpdated: (peers: PeerInfo[]) => void = () => { };
    onHistoryUpdated: (history: any[], isDetached: boolean, frontiers: any[]) => void = () => { };

    constructor(private app: App, private settings: P2PSettings) {
        this.doc = new LoroDoc();
        this.tree = this.doc.getTree('obsidian-vault');
        this.pathMap = this.doc.getMap('path-to-node');
        // Initial timeout 30s for ephemeral data
        this.ephemeral = new EphemeralStore(30000);

        // Initialize Provider Manager
        this.providerManager = new ProviderManager();
        this.providerManager.onPeersUpdated = (peers) => {
            this.log(`Peers updated: [${peers.map(p => `${p.id}(${p.source})`).join(', ')}]`);
            this.onPeersUpdated(peers);
        };

        this.doc.subscribe(event => {
            if (event.by === 'local') {
                // Local edit
            } else {
                this.log(`Remote Loro Update received`);
                this.applyToDisk();
            }
            // Debounce history updates to avoid UI spam on massive syncs
            this.broadcastHistory();
        });

        // Set local state for presence
        this.updatePresence({
            name: this.settings.deviceName,
            color: this.settings.userColor,
        });
    }

    /** Initialize Loro WASM - MUST be called before constructor */
    static async initializeWasm(app: App, manifestDir: string) {
        try {
            const wasmPath = `${manifestDir}/loro.wasm`;
            this.logStatic(`Loading WASM from ${wasmPath}`);
            const wasmBytes = await app.vault.adapter.readBinary(wasmPath);
            // Default export in loro-crdt is the init function
            await (init as any)(wasmBytes);
            this.logStatic(`Loro WASM initialized successfully`);
        } catch (e) {
            logger.error(`[P2P Loro] Failed to initialize WASM:`, e);
            throw e;
        }
    }

    private static logStatic(msg: string) {
        logger.debug(`[P2P Loro] ${msg}`);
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
        this.ephemeral.set(myId, { ...current, ...data });
    }

    setLocalNetworkMetadata(ips: string[], isHost: boolean, port?: number) {
        this.updatePresence({
            ip: ips.length > 0 ? ips[0] : undefined,
            isHost: isHost,
            port: port,
        });
    }

    refreshPeerList() {
        const peers = this.providerManager.getPeers();
        this.onPeersUpdated(peers);
    }

    /**
     * Helper to export document snapshot for persistence.
     */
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
            // Traverse from current frontiers backwards through the entire DAG
            this.doc.travelChangeAncestors(this.doc.frontiers(), (change) => {
                const peerData = this.ephemeral.get(change.peer) as Record<string,any> || {};
                let peerName = peerData.name;
                if (!peerName) {
                    peerName = change.peer === this.doc.peerIdStr ? 'You' : 'Unknown Peer';
                }

                history.push({
                    peerId: change.peer,
                    peerName: peerName,
                    timestamp: change.timestamp * 1000, 
                    lamport: change.lamport,
                    message: change.message || 'Synchronized vault updates',
                    // The frontier right AT this commit
                    frontiers: [{ peer: change.peer, counter: change.counter }],
                    // The dependencies (the frontiers just BEFORE this commit)
                    deps: change.deps 
                });
                return true; 
            });
        } catch (e) {
            logger.error('Failed to traverse history', e);
        }
        // Return sorted newest first
        return history.sort((a,b) => b.timestamp - a.timestamp);
    }

    getDiff(fromFrontiers: any[], toFrontiers: any[]) {
        try {
            // returns [ContainerID, JsonDiff][]
            return this.doc.diff(fromFrontiers, toFrontiers, true);
        } catch (e) {
            logger.error('Failed to compute diff', e);
            return [];
        }
    }

    get isDetached(): boolean {
        // @ts-ignore - usually available in Loro 1.x
        return this.doc.isDetached ? this.doc.isDetached() : false;
    }

    async checkout(frontiers: any[]) {
        if (!frontiers || frontiers.length === 0) return;
        try {
            this.doc.checkout(frontiers);
            this.log('Checked out to past version', frontiers);
            await this.applyToDisk();
            this.onPeersUpdated(this.providerManager.getPeers()); // Force UI trigger
        } catch (e) {
            logger.error('Failed to checkout', e);
        }
    }

    async checkoutToLatest() {
        try {
            this.doc.checkoutToLatest();
            this.log('Returned to latest version');
            await this.applyToDisk();
            this.onPeersUpdated(this.providerManager.getPeers());
        } catch (e) {
            logger.error('Failed to return to latest', e);
        }
    }

    // ─── Vault ↔ Loro sync ───────────────────────────────────────

    private getOrCreateNode(path: string, isFolder: boolean): LoroTreeNode | undefined {
        const existingId = this.pathMap.get(path) as TreeID;
        if (existingId) return this.tree.getNodeByID(existingId);

        const parts = path.split('/');
        const name = parts.pop()!;
        let parentId: TreeID | undefined = undefined;

        if (parts.length > 0) {
            const parentPath = parts.join('/');
            const parentNode = this.getOrCreateNode(parentPath, true);
            if (parentNode) parentId = parentNode.id;
        }

        const node = this.tree.createNode(parentId);
        const data = node.data;
        data.set('name', name);
        data.set('type', isFolder ? 'folder' : 'file');
        
        if (!isFolder) {
            data.setContainer('content', new LoroText());
        }

        this.pathMap.set(path, node.id);
        return node;
    }

    handleLocalDelete(file: TAbstractFile) {
        if (this.isRemoteUpdate) return;
        
        const nodeId = this.pathMap.get(file.path) as TreeID;
        if (!nodeId) return;

        this.tree.delete(nodeId);
        this.pathMap.delete(file.path);
        this.doc.commit();
    }

    async handleLocalModify(file: TAbstractFile) {
        if (this.isRemoteUpdate) return;
        if (!(file instanceof TFile) || file.extension !== 'md') return;

        const content = await this.app.vault.read(file);
        
        const node = this.getOrCreateNode(file.path, false);
        if (!node) return;
        
        const data = node.data;
        const loroText = data.get('content') as LoroText;
        if (loroText && loroText.toString() !== content) {
            loroText.update(content);
            this.doc.commit();
        }
    }

    applyToDisk = debounce(async () => {
        this.isRemoteUpdate = true;
        try {
            for (const [path, nodeId] of (this.pathMap as any).entries()) {
                const node = this.tree.getNodeByID(nodeId as TreeID);
                if (!node) {
                    this.pathMap.delete(path);
                    continue;
                }

                const data = node.data;
                const type = data.get('type');
                if (type === 'file') {
                    const loroText = data.get('content') as LoroText;
                    if (!loroText) continue;

                    const content = loroText.toString();
                    const file = this.app.vault.getAbstractFileByPath(path);
                    
                    if (file instanceof TFile) {
                        const current = await this.app.vault.read(file);
                        if (current !== content && content !== '') {
                            await this.app.vault.modify(file, content);
                        }
                    } else if (!file) {
                        await this.ensureFolder(path);
                        await this.app.vault.create(path, content);
                    }
                }
            }
        } catch (e) {
            logger.error("Loro Sync Write Error", e);
        } finally {
            this.isRemoteUpdate = false;
        }
    }, 500, true);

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
        this.doc.commit();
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

    /**
     * Get the peer ID of this Loro instance.
     */
    get peerId(): string {
        return this.doc.peerIdStr;
    }
}
