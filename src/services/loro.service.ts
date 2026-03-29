import type { LoroDoc, LoroTree, LoroText, LoroMap, LoroList, TreeID, LoroTreeNode, ContainerID, EphemeralStore } from 'loro-crdt';
import { logger } from './logger.service';
import { App, TFile, TAbstractFile, debounce, Notice, TFolder, FileSystemAdapter } from 'obsidian';
import { P2PSettings } from '../settings';
import { ProviderManager } from './provider-manager.service';
import { LocalStrategy } from './strategies/local-strategy';
import { MqttStrategy } from './strategies/mqtt-strategy';
import { PeerInfo } from './p2p-types';

// Declare classes for dynamic loading
let LoroDocClass: any;
let EphemeralStoreClass: any;
let LoroTextClass: any;

export class LoroService {
    public doc!: LoroDoc;
    public tree!: LoroTree;
    public pathMap!: LoroMap;
    public ephemeral!: EphemeralStore;
    public providerManager: ProviderManager;
    public isRemoteUpdate: boolean = false;
    
    public onPeersUpdated: (peers: PeerInfo[]) => void = () => { };
    public onHistoryUpdated: (history: any[], isDetached: boolean, frontiers: any[]) => void = () => { };
    
    private initialized: boolean = false;

    constructor(private app: App, private settings: P2PSettings) {
        // Core services can be registered, but Loro Doc logic will wait for initialize()
        this.providerManager = new ProviderManager();
        this.providerManager.registerStrategy(new LocalStrategy());
        this.providerManager.registerStrategy(new MqttStrategy());
        
        this.providerManager.onPeersUpdated = (peers) => {
            this.log(`Peers updated: [${peers.map(p => `${p.id}(${p.source})`).join(', ')}]`);
            this.onPeersUpdated(peers);
        };
    }

    private checkWasmExists(): boolean {
        try {
            const fs = require('fs');
            const path = require('path');
            // @ts-ignore
            const wasmPath = path.join(this.app.vault.adapter.getBasePath(), this.app.vault.configDir, 'plugins/obsidian-plugin-p2p/loro_wasm_bg.wasm');
            
            // Standard backup path check
            const pluginDir = (this.app.vault.adapter as any).getFullPath?.('.obsidian/plugins/obsidian-plugin-p2p') 
                || path.join((this.app.vault.adapter as any).basePath, '.obsidian/plugins/obsidian-plugin-p2p');
            const fullPath = path.join(pluginDir, 'loro_wasm_bg.wasm');

            if (fs.existsSync(fullPath)) return true;
            
            // Fallback for different environments or __dirname usage
            if (typeof __dirname !== 'undefined') {
                if (fs.existsSync(path.join(__dirname, 'loro_wasm_bg.wasm'))) return true;
            }

            return false;
        } catch (e) {
            logger.error('Error checking for WASM file', e);
            return false;
        }
    }

    /**
     * Lazy initialize Loro WASM and core structures.
     * This avoids blocking the main Obsidian thread during plugin load.
     */
    async initialize() {
        if (this.initialized) return;
        
        try {
            this.log('Checking for Loro WASM binary...');
            if (!this.checkWasmExists()) {
                const msg = 'Loro WASM binary (loro_wasm_bg.wasm) is missing. If you installed via BRAT, please ensure all release assets were downloaded. P2P Sync is disabled.';
                logger.error(msg);
                new Notice(msg, 10000);
                return;
            }

            this.log('Initializing Loro Doc and EphemeralStore (Dynamic Load)...');
            
            // Dynamic required to avoid top-level WASM init
            const loro = require('loro-crdt');
            LoroDocClass = loro.LoroDoc;
            EphemeralStoreClass = loro.EphemeralStore;
            LoroTextClass = loro.LoroText;

            this.doc = new LoroDocClass();
            this.tree = this.doc.getTree('obsidian-vault');
            this.pathMap = this.doc.getMap('path-to-node');
            
            // Initial timeout 30s for ephemeral data
            this.ephemeral = new EphemeralStoreClass(30000);
            
            this.setupSubscriptions();
            
            this.initialized = true;
            this.log('Loro initialized successfully');

            // Initial presence
            this.updatePresence({
                name: this.settings.deviceName,
                color: this.settings.userColor,
            });
        } catch (err) {
            logger.error('Failed to initialize LoroService', err);
            new Notice('Failed to initialize P2P Sync (Loro). Check console for details.');
            throw err;
        }
    }

    private setupSubscriptions() {
        this.doc.subscribe(event => {
            if (event.by === 'local') {
                this.providerManager.broadcast(this.exportUpdate());
            } else {
                this.log(`Remote Loro Update received`);
                this.applyToDisk();
            }
            this.broadcastHistory();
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
        this.ephemeral.set(myId, { ...current, ...data });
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
            data.setContainer('content', new LoroTextClass());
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
