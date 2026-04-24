import { App, Plugin, TFile, Notice, debounce, Events } from 'obsidian';
import { P2PSettings, DEFAULT_SETTINGS } from './settings-types';
import { P2PSyncSettingTab } from './settings';
import { LoroService } from './services/loro.service';
import { logger, updateLoggerSettings } from './services/logger.service';
import { S3SyncService } from './services/s3-sync.service';
import { LeaderElectionService } from './services/leader-election.service';
import { SecurityService } from './security';
import { ConfigSharingService } from './services/config-sharing.service';
import { buildCursorExtension } from './cursor-extension';
import { FileTransferService } from './services/file-transfer.service';
import { LocalServerService } from './services/local-server.service';
import { PeerInfo } from './services/p2p-types';
import { P2PSidebarView, VIEW_TYPE_P2P_SIDEBAR } from './ui/SidebarView';
import { docStore, updateLoroState } from './ui/loroStore';
import { ENABLE_QR_FUNCTIONALITY } from './settings-types';
import { NoteBlobService } from './services/note-blob.service';
import { ProviderManager } from './services/provider-manager.service';
import { SyncOrchestrator } from './services/sync-orchestrator';
import { P2PBootstrapper } from './bootstrapper';
import { SystemState } from './services/interfaces';

export default class P2PSyncPlugin extends Plugin {
    settings: P2PSettings;
    bootstrapper: P2PBootstrapper;
    
    // Core Services (Proxies from bootstrapper for backward compatibility/UI access)
    public get events() { return this.bootstrapper?.loroService?.events; }
    public get loroService() { return this.bootstrapper?.loroService; }
    public get noteBlobService() { return this.bootstrapper?.noteBlob; }
    public get providerManager() { return this.bootstrapper?.providerManager; }
    public get syncOrchestrator() { return this.bootstrapper?.syncOrchestrator; }
    public get fileTransfer() { return this.bootstrapper?.fileTransfer; }
    public get security() { return this.bootstrapper?.security; }
    public get leaderElection() { return this.bootstrapper?.leaderElection; }
    public get s3Sync() { return this.bootstrapper?.s3Sync; }
    public get configSharing() { return this.bootstrapper?.configSharing; }
    public get localServer() { return this.bootstrapper?.localServer; }
    public get localHostElection() { return this.bootstrapper?.localHostElection; }
    
    // Bridge for UI
    public connectedClients: PeerInfo[] = [];
    public saveSettingsDebounced = debounce(this.saveSettings.bind(this), 1000, true);

    async onload() {
        performance.mark('p2p-onload-start');
        logger.info(`[Main] Booting P2P Sync Plugin v${this.manifest.version}`);
        
        await this.loadSettings();
        performance.mark('p2p-settings-loaded');
        
        updateLoggerSettings(this.settings);
        performance.mark('p2p-logger-ready');

        // 1. UI Registration
        this.registerView(
            VIEW_TYPE_P2P_SIDEBAR,
            (leaf) => new P2PSidebarView(leaf, this)
        );
        
        this.addRibbonIcon('history', 'P2P History & Rooms', () => {
            this.activateView();
        });

        this.addCommand({
            id: 'open-p2p-history-sidebar',
            name: 'Open P2P History & Rooms',
            callback: () => this.activateView()
        });

        this.addCommand({
            id: 'p2p-dump-debug-state',
            name: 'P2P: Dump Sync State (File Transfers)',
            callback: () => {
                if (this.fileTransfer) {
                    this.fileTransfer.debugState();
                    new Notice('P2P Sync State dumped to console');
                }
            }
        });

        this.addCommand({
            id: 'p2p-dump-loro-tree',
            name: 'P2P: Dump Loro Tree Structure (Registry)',
            callback: () => {
                if (this.loroService) {
                    console.log(this.loroService.dumpTree());
                    new Notice('Loro Tree dumped to console (Ctrl+Shift+I)');
                }
            }
        });

        this.addCommand({
            id: 'p2p-print-peers',
            name: 'P2P: Print all discovery peers (Console)',
            callback: () => {
                if (this.providerManager) {
                    const peers = this.providerManager.getPeers();
                    console.log('--- P2P Discovery Peers ---');
                    if (peers.length === 0) console.log('No peers discovered.');
                    peers.forEach(p => {
                        const sourceStr = p.source.toUpperCase();
                        console.log(`[${sourceStr}] ${p.name} @ ${p.id}`);
                    });
                    new Notice(`Printed ${peers.length} peers to console (Ctrl+Shift+I)`);
                }
            }
        });

        this.addCommand({
            id: 'p2p-print-connections',
            name: 'P2P: Print active WebRTC connections (Console)',
            callback: () => {
                if (this.providerManager && this.loroService) {
                    const connections = this.providerManager.getActiveWebRTCConnections();
                    const selfName = this.settings.deviceName || 'Self';
                    const selfId = this.loroService.doc.peerIdStr;

                    console.log('--- Active WebRTC Connections ---');
                    if (connections.length === 0) console.log('No active WebRTC connections.');
                    connections.forEach(c => {
                        console.log(`[${c.sourceType}] ${selfName} @ ${selfId} --> ${c.peer.name} @ ${c.peer.id}`);
                    });
                    new Notice(`Printed ${connections.length} active connections to console`);
                }
            }
        });

        this.addCommand({
            id: 'p2p-full-reset',
            name: 'P2P: RESET Sync Engine (Master Clean Slate)',
            callback: async () => {
                if (this.bootstrapper?.getStateTracker().getState() !== SystemState.READY) {
                    new Notice('P2P engine is still booting...');
                    return;
                }
                const confirmed = await this.confirmReset();
                if (confirmed) {
                    await this.loroService.fullReset(this.noteBlobService, this.fileTransfer);
                }
            }
        });

        // 2. Settings Tab
        this.addSettingTab(new P2PSyncSettingTab(this.app, this));

        // 3. Defer Heavy Initialization via Bootstrapper
        const internalEvents = new Events(); // Use an internal events bus for core services
        this.bootstrapper = new P2PBootstrapper(internalEvents);
        this.bindPersistentEvents();
        this.app.workspace.onLayoutReady(async () => {
             await this.bootstrapper.boot(this, this.app, this.settings, internalEvents);
             this.bindEphemeralEvents();
        });

        performance.mark('p2p-onload-end');
        this.reportPerformance('Onload Shell', 'p2p-onload-start', 'p2p-onload-end');

        // 4. Status Bar Initialization
        this.statusBarItem = this.addStatusBarItem();
        this.updateStatusBar('Disconnected');
    }

    private statusBarItem: HTMLElement;
    private updateStatusBar(text: string) {
        if (this.statusBarItem) {
            const peers = this.connectedClients.length;
            this.statusBarItem.setText(`P2P: ${peers} Peers | ${text}`);
            this.statusBarItem.classList.toggle('p2p-syncing', text.includes('↓'));
        }
    }

    private reportPerformance(label: string, start: string, end: string) {
        try {
            const measure = performance.measure(`P2P:${label}`, start, end);
            console.log(`[P2P Perf] ${label}: ${measure.duration.toFixed(2)}ms`);
        } catch (e) {}
    }

    private bindEphemeralEvents() {
        if (!this.bootstrapper) return;

        // Link statuses to UI
        this.bootstrapper.getStateTracker().onStateChange((state) => {
            const stateMap: Record<SystemState, string> = {
                [SystemState.BOOTING]: 'Starting up...',
                [SystemState.HYDRATING]: 'Preparing sync engine...',
                [SystemState.RECONCILING]: 'Checking local files...',
                [SystemState.RECONCILED]: 'Local files ready',
                [SystemState.READY]: 'Connected & Syncing'
            };
            this.updateStatusBar(stateMap[state as SystemState] || 'Unknown');
        });

        // 1. External UI Bridge (Registry updates, peer lists)
        this.events.on('loro:peers-updated', (peers: PeerInfo[]) => {
            this.connectedClients = peers;
            updateLoroState({ peers });
            
            const settingTab = (this.app as any).setting.lastTab;
            if (settingTab instanceof P2PSyncSettingTab) {
                settingTab.updatePeerList();
            }
        });

        // Listen to signaling status changes
        if (this.providerManager) {
            this.providerManager.onSignalingStatusChanged = () => {
                const settingTab = (this.app as any).setting.lastTab;
                if (settingTab instanceof P2PSyncSettingTab) {
                    settingTab.updatePeerList();
                }
            };
        }

        this.events.on('loro:doc-replaced', (newCore: any) => {
            logger.warn('[Core] CRDT Document replaced. Refreshing network providers...');
            this.providerManager?.setupLoro(newCore, this.loroService.ephemeral);
            this.fileTransfer?.initialize(); // Refresh registry references
            docStore.set(newCore.doc);
        });

        this.events.on('loro:history-updated', (history: any[], isDetached: boolean, frontiers: any[]) => {
            updateLoroState({ 
                history: history as any,
                isDetached,
                currentFrontiers: frontiers
            });
        });
    }

    private bindPersistentEvents() {
        this.registerEvent(this.app.workspace.on('file-open', () => {
            if (this.bootstrapper?.getStateTracker().getState() < SystemState.READY) return;
            this.refreshHistory();
        }));

        this.registerInterval(
            window.setInterval(() => {
                if (this.bootstrapper?.getStateTracker().getState() < SystemState.READY) return;
                this.refreshHistory();
            }, 3000)
        );

        // 2. Obsidian Vault Watchers (Main Loop)
        this.registerEvent(this.app.vault.on('modify', (file) => {
            if (this.bootstrapper?.getStateTracker().getState() < SystemState.READY) return;
            if (file instanceof TFile) {
                if (file.extension === 'md') {
                    this.loroService?.handleLocalModify(file);
                } else if (this.fileTransfer) {
                    this.fileTransfer.handleLocalFile(file);
                }
            }
        }));
        
        this.registerEvent(this.app.vault.on('delete', (file) => {
            if (this.bootstrapper?.getStateTracker().getState() < SystemState.READY) return;
            this.loroService?.handleLocalDelete(file.path);
        }));
        this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
            if (this.bootstrapper?.getStateTracker().getState() < SystemState.READY) return;
            this.loroService?.handleLocalRename(oldPath, file.path);
        }));

        this.registerEvent(this.app.vault.on('create', (file) => {
            if (this.bootstrapper?.getStateTracker().getState() < SystemState.READY) return;
            if (file instanceof TFile) {
                if (file.extension === 'md') {
                    this.loroService?.getOrCreateNode(file.path, false);
                } else if (this.fileTransfer) {
                    this.fileTransfer.handleLocalFile(file);
                }
            } else {
                this.loroService?.getOrCreateNode(file.path, true);
            }
        }));

        // 3. Editor Extensions
        this.registerEditorExtension(buildCursorExtension(this));

        logger.info('[Main] Persistent plugin events wired.');
    }

    async activateView() {
        const { workspace } = this.app;
        const leaves = workspace.getLeavesOfType(VIEW_TYPE_P2P_SIDEBAR);
        
        if (leaves.length > 0) {
            // Toggle: If it exists, remove it
            leaves.forEach(leaf => leaf.detach());
            logger.debug('[Ribbon Toggle] Detached P2P Sidebar');
        } else {
            // Create a new leaf in the right sidebar
            const leaf = workspace.getRightLeaf(false);
            if (leaf) {
                await leaf.setViewState({
                    type: VIEW_TYPE_P2P_SIDEBAR,
                    active: true,
                });
                workspace.revealLeaf(leaf);
                logger.debug('[Ribbon Toggle] Revealed P2P Sidebar');
            }
        }
    }

    async initializeP2P() {
        if (this.bootstrapper) {
            await this.bootstrapper.destroy();
        }
        const internalEvents = new Events();
        this.bootstrapper = new P2PBootstrapper(internalEvents);
        await this.bootstrapper.boot(this, this.app, this.settings, internalEvents);
        this.bindEphemeralEvents();
    }

    async refreshHistory() {
        if (!this.fileTransfer || this.bootstrapper?.getStateTracker().getState() < SystemState.READY) return;

        const patch: Partial<any> = {
            activeTransfers: this.fileTransfer.getActiveTransfers(),
            conflicts: this.fileTransfer.getConflicts()
        };

        // Also refresh history for active file if it's a markdown file
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile && activeFile.extension === 'md' && this.noteBlobService && this.loroService) {
            const nodeId = this.loroService.getIDByPath(activeFile.path);
            if (nodeId) {
                const noteDoc = await this.noteBlobService.getDoc(nodeId);
                if (noteDoc) {
                    patch.history = this.loroService.getHistory(noteDoc);
                    patch.isDetached = this.loroService.getIsDetached(noteDoc);
                    patch.historyTitle = `History: ${activeFile.name}`;
                    patch.currentDoc = noteDoc;
                }
            }
        } else if (this.loroService) {
            // Fallback to global history if no file is active
            patch.history = this.loroService.getHistory();
            patch.isDetached = this.loroService.isDetached;
            patch.historyTitle = 'Global Activity';
            patch.currentDoc = this.loroService.doc;
        }

        updateLoroState(patch);
        this.updateStatusBar(this.fileTransfer.getStatusSummary());
    }

    async reloadLocalStrategy() {
        if (!this.loroService?.doc || !this.bootstrapper) return;
        const roomName = this.settings.secretKey || 'default-room';
        
        await this.providerManager.disconnectStrategy('local');
        
        if (this.settings.enableLocalSync) {
            // These should already be instantiated by the bootstrapper
            if (this.localHostElection) {
                await this.localHostElection.startElection();
            }
            // providerManager.connectStrategy will be called by localHostElection or manually
            await this.providerManager.connectStrategy('local', roomName, this.settings);
        } else {
            if (this.localHostElection) {
                this.localHostElection.stop();
            }
            if (this.localServer) {
                this.localServer.stopServer();
            }
        }
    }

    async reloadMqttStrategy() {
        if (!this.loroService?.doc || !this.providerManager) return;
        const roomName = this.settings.secretKey || 'default-room';
        await this.providerManager.disconnectStrategy('mqtt');
        if (this.settings.enableMqttDiscovery) {
            await this.providerManager.connectStrategy('mqtt', roomName, this.settings);
        }
    }

    public requestConfigFromPeer(peerId: string) {
        this.configSharing?.requestConfig(peerId);
    }

    public shareConfigWithPeer(peerId: string) {
        this.configSharing?.shareConfig(peerId);
    }

    public getRoomName(): string {
        return this.settings.secretKey || 'default-room';
    }

    async onunload() {
        if (this.bootstrapper) {
            await this.bootstrapper.destroy();
        }
        logger.info('P2P Sync Plugin unloaded');
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings(patch?: Partial<P2PSettings>) {
        if (patch) {
            this.settings = Object.assign({}, this.settings, patch);
        }
        await this.saveData(this.settings);
        updateLoggerSettings(this.settings);
    }

    async confirmReset(): Promise<boolean> {
        return window.confirm("DANGER: WIPE SYNC STATE?\n\nThis will clear all CRDT metadata and IndexedDB caches. Physical files will NOT be deleted, but sync history will be LOST and the vault will be re-indexed.\n\nContinue?");
    }
}