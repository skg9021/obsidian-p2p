import { App, Plugin, TFile, Notice, debounce, Events } from 'obsidian';
import { P2PSettings, DEFAULT_SETTINGS, P2PSyncSettingTab } from './settings';
import { LoroService } from './services/loro.service';
import { logger, updateLoggerSettings } from './services/logger.service';
import { S3SyncService } from './services/s3-sync.service';
import { LeaderElectionService } from './services/leader-election.service';
import { SecurityService } from './security';
import { ConfigSharingService } from './services/config-sharing.service';
import { buildCursorExtension } from './cursor-extension';
import { FileTransferService } from './services/file-transfer.service';
import { LocalServerService } from './services/local-server.service';
import { LocalNetworkHostElectionService } from './services/local-network-host-election.service';
import { PeerInfo } from './services/p2p-types';
import { P2PSidebarView, VIEW_TYPE_P2P_SIDEBAR } from './ui/SidebarView';
import { docStore, updateLoroState } from './ui/loroStore';

import { NoteBlobService } from './services/note-blob.service';
import { ProviderManager } from './services/provider-manager.service';
import { SyncOrchestrator } from './services/sync-orchestrator';
import { LocalStrategy } from './services/strategies/local-strategy';
import { MqttStrategy } from './services/strategies/mqtt-strategy';
import { IndexedDBBlobStorage } from './services/storage/indexed-db.storage';

export default class P2PSyncPlugin extends Plugin {
    settings: P2PSettings;
    
    // Core Services
    events: Events;
    loroService: LoroService;
    noteBlobService: NoteBlobService;
    providerManager: ProviderManager;
    syncOrchestrator: SyncOrchestrator;
    
    // Feature Services
    s3Sync: S3SyncService;
    leaderElection: LeaderElectionService;
    security: SecurityService;
    configSharing: ConfigSharingService;
    fileTransfer: FileTransferService;
    localServer: LocalServerService;
    localHostElection: LocalNetworkHostElectionService;

    // Bridge for UI
    public connectedClients: PeerInfo[] = [];
    public saveSettingsDebounced = debounce(this.saveSettings.bind(this), 1000, true);

    async onload() {
        performance.mark('p2p-onload-start');
        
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
            id: 'p2p-full-reset',
            name: 'P2P: RESET Sync Engine (Master Clean Slate)',
            callback: async () => {
                const confirmed = await this.confirmReset();
                if (confirmed) {
                    await this.loroService.fullReset(this.noteBlobService, this.fileTransfer);
                }
            }
        });

        // 2. Settings Tab
        this.addSettingTab(new P2PSyncSettingTab(this.app, this));

        // 3. Defer Heavy Initialization
        this.app.workspace.onLayoutReady(() => {
            this.initializePlugin();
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

    private async initializePlugin() {
        performance.mark('p2p-init-start');
        logger.info('Initializing P2P background services...');
        
        // 1. Composition Root - Instantiate all decoupled services
        this.events = new Events();
        const blobStorage = new IndexedDBBlobStorage();
        this.noteBlobService = new NoteBlobService(this.app, this.settings, this.events, blobStorage);
        this.providerManager = new ProviderManager(this.events);
        this.loroService = new LoroService(this.app, this, this.settings, this.events);
        this.syncOrchestrator = new SyncOrchestrator(
            this.loroService, 
            this.noteBlobService, 
            this.providerManager, 
            this.events
        );

        this.security = new SecurityService(this.settings.secretKey);
        this.leaderElection = new LeaderElectionService(
            this.loroService, 
            this.providerManager, 
            this.events
        );

        // Event Listeners
        this.events.on('loro:doc-replaced', (newDoc: any) => {
            logger.warn('[Core] CRDT Document replaced. Refreshing network providers...');
            this.providerManager?.initialize(newDoc, this.loroService.ephemeral);
            this.fileTransfer?.initialize(); // Refresh registry references
            docStore.set(newDoc);
        });

        this.registerInterval(
            window.setInterval(() => {
                if (this.loroService && this.fileTransfer) {
                    const details = this.loroService.getSyncDetails(this.fileTransfer);
                    updateLoroState({
                        activeTransfers: details.transfers,
                        conflicts: details.conflicts
                    });
                    this.updateStatusBar(this.fileTransfer.getStatusSummary());
                }
            }, 3000)
        );

        // 2. Register Networking Strategies
        this.providerManager.registerStrategy(new LocalStrategy());
        this.providerManager.registerStrategy(new MqttStrategy());

        // 3. Event Bridges (UI connection)
        this.events.on('loro:peers-updated', (peers: PeerInfo[]) => {
            this.connectedClients = peers;
            updateLoroState({ peers });
            
            const settingTab = (this.app as any).setting.lastTab;
            if (settingTab instanceof P2PSyncSettingTab) {
                settingTab.updatePeerList();
            }
        });

        this.events.on('loro:history-updated', (history: any[], isDetached: boolean, currentFrontiers: any[]) => {
            updateLoroState({
                history: history as any, // Cast to match store expectations if needed, but history is HistoryItem[]
                isDetached,
                currentFrontiers
            });
        });

        // 4. Initialize Networking & Sync (Heavy WASM init inside)
        try {
            await this.initializeP2P();
        } catch (e) {
            logger.error('Failed to initialize P2P Networking', e);
        }

        // 5. Register Post-Init Listeners (File Watchers)
        this.registerEvent(this.app.vault.on('modify', (file) => {
            if (file instanceof TFile) {
                if (file.extension === 'md') {
                    this.loroService?.handleLocalModify(file);
                } else if (this.fileTransfer) {
                    this.fileTransfer.handleLocalFile(file);
                }
            }
        }));
        this.registerEvent(this.app.vault.on('delete', (file) => this.loroService.handleLocalDelete(file.path)));
        this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
            this.loroService?.handleLocalRename(oldPath, file.path);
        }));

        this.registerEvent(this.app.vault.on('create', (file) => {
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

        // 6. GUI Extensions
        this.registerEditorExtension(buildCursorExtension(this));

        logger.info('P2P background services ready');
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
        const roomName = this.settings.secretKey || 'default-room';
        
        // 1. Initialize Loro (Lazy load WASM)
        await this.loroService.initialize(this.noteBlobService, this.providerManager);
        if (!this.loroService.doc) {
            logger.warn('P2P Initialization aborted: Loro doc is not loaded.');
            return;
        }

        docStore.set(this.loroService.doc);

        await this.noteBlobService.initialize();
        this.noteBlobService.setMainPeerId(this.loroService.doc.peerIdStr);

        this.configSharing = new ConfigSharingService(
            this.loroService, 
            this.providerManager, 
            this.security, 
            this.settings, 
            this.saveSettings.bind(this)
        );
        this.s3Sync = new S3SyncService(
            this.settings, 
            this.loroService, 
            this.security, 
            this.leaderElection
        );
        this.fileTransfer = new FileTransferService(
            this.app, 
            this.loroService, 
            this.providerManager, 
            this.noteBlobService, 
            this.settings, 
            this.s3Sync
        );

        // Expose for console debugging
        (window as any).p2p = this.fileTransfer;

        // 2. Load Registry Snapshot or Bootstrap Genesis
        const loaded = await this.loroService.loadRegistrySnapshot();
        if (loaded) {
            logger.info('[P2P] Registry loaded from disk. Running audit...');
            await this.loroService.auditDisk();
        } else {
            logger.info('[P2P] No registry found. Performing Genesis Bootstrap...');
            await this.loroService.bootstrapGenesisVault();
        }

        this.providerManager.initialize(this.loroService.doc, this.loroService.ephemeral);
        
        if (this.settings.enableMqttDiscovery) {
            await this.providerManager.connectStrategy('mqtt', roomName, this.settings);
        }

        this.configSharing.setupProviderActions();
        this.fileTransfer.initialize();
        
        if (this.settings.enableS3Sync) {
            await this.s3Sync.initialize();
        }

        if (this.settings.enableLocalSync) {
            this.localServer = new LocalServerService(this.settings);
            this.localHostElection = new LocalNetworkHostElectionService(
                this, 
                this.loroService, 
                this.providerManager
            );
            await this.localHostElection.initialize();
        }

        updateLoroState({
            roomName: this.settings.secretKey || 'default-room',
            status: 'connected'
        });
    }

    async reloadLocalStrategy() {
        if (!this.loroService?.doc) return;
        const roomName = this.settings.secretKey || 'default-room';
        await this.providerManager.disconnectStrategy('local');
        
        if (this.settings.enableLocalSync) {
            if (!this.localServer) {
                this.localServer = new LocalServerService(this.settings);
            }
            if (!this.localHostElection) {
                this.localHostElection = new LocalNetworkHostElectionService(
                    this, 
                    this.loroService, 
                    this.providerManager
                );
                await this.localHostElection.initialize();
            }
            await this.providerManager.connectStrategy('local', roomName, this.settings);
        } else {
            this.localServer?.stopServer();
            this.localHostElection?.destroy();
            this.localServer = null as any;
            this.localHostElection = null as any;
        }
    }

    async reloadMqttStrategy() {
        if (!this.loroService?.doc) return;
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
        if (this.noteBlobService) {
            await this.noteBlobService.flushAll();
        }
        if (this.loroService) {
            await this.loroService.flushRegistry();
            this.loroService.destroy();
        }
        this.s3Sync?.destroy();
        this.leaderElection?.destroy();
        this.localServer?.stopServer();
        this.localHostElection?.destroy();
        logger.info('P2P Sync Plugin unloaded');
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
        updateLoggerSettings(this.settings);
    }

    async confirmReset(): Promise<boolean> {
        return window.confirm("DANGER: WIPE SYNC STATE?\n\nThis will clear all CRDT metadata and IndexedDB caches. Physical files will NOT be deleted, but sync history will be LOST and the vault will be re-indexed.\n\nContinue?");
    }
}

export const ENABLE_QR_FUNCTIONALITY = false;