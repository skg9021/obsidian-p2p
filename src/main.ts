import { App, Plugin, TFile, Notice, debounce } from 'obsidian';
import { P2PSettings, DEFAULT_SETTINGS, P2PSyncSettingTab } from './settings';
import type { LoroService } from './services/loro.service';
import { logger, updateLoggerSettings } from './services/logger.service';
import type { S3SyncService } from './services/s3-sync.service';
import type { LeaderElectionService } from './services/leader-election.service';
import type { SecurityService } from './security';
import type { ConfigSharingService } from './services/config-sharing.service';
import { buildCursorExtension } from './cursor-extension';
import type { FileTransferService } from './services/file-transfer.service';
import type { LocalServerService } from './services/local-server.service';
import type { LocalNetworkHostElectionService } from './services/local-network-host-election.service';
import type { PeerInfo } from './services/p2p-types';
import { P2PSidebarView, VIEW_TYPE_P2P_SIDEBAR } from './ui/SidebarView';
import { docStore, updateLoroState } from './ui/loroStore';

export default class P2PSyncPlugin extends Plugin {
    settings: P2PSettings;
    loroService: LoroService;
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
        performance.mark('p2p-view-registered');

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
            name: 'P2P: Dump Sync State & Loro Tree',
            callback: () => {
                if (this.fileTransfer) {
                    this.fileTransfer.debugState();
                    new Notice('P2P Sync State dumped to console (Ctrl+Shift+I)');
                } else {
                    new Notice('P2P Service not initialized yet.');
                }
            }
        });
        this.addCommand({
            id: 'p2p-full-reindex',
            name: 'P2P: Full Vault Re-indexing',
            callback: () => {
                if (this.fileTransfer) {
                    this.fileTransfer.proactiveScan();
                    new Notice('P2P Vault re-indexing started in background...');
                } else {
                    new Notice('P2P Service not initialized yet.');
                }
            }
        });

        performance.mark('p2p-commands-added');

        // 2. Settings Tab
        this.addSettingTab(new P2PSyncSettingTab(this.app, this));
        performance.mark('p2p-tab-added');

        // 3. Defer Heavy Initialization
        this.app.workspace.onLayoutReady(() => {
            performance.mark('p2p-layout-ready');
            this.initializePlugin();
        });

        performance.mark('p2p-onload-end');
        this.reportPerformance('Onload Shell', 'p2p-onload-start', 'p2p-onload-end');
        
        logger.info('P2P Sync Plugin shell loaded (deferred initialization)');
    }

    private reportPerformance(label: string, start: string, end: string) {
        try {
            const measure = performance.measure(`P2P:${label}`, start, end);
            console.log(`[P2P Perf] ${label}: ${measure.duration.toFixed(2)}ms`);
        } catch (e) {
            // performance.measure can fail if marks are missing
        }
    }

    private async initializePlugin() {
        performance.mark('p2p-init-start');
        logger.info('Initializing P2P background services...');
        
        // 1. Dynamic Imports for Core Services
        const { LoroService } = await import('./services/loro.service');
        const { SecurityService } = await import('./security');
        const { LeaderElectionService } = await import('./services/leader-election.service');
        performance.mark('p2p-core-imports-done');

        this.loroService = new LoroService(this.app, this.settings);
        this.security = new SecurityService(this.settings.secretKey);
        this.leaderElection = new LeaderElectionService(this.loroService);

        // 2. Event Bridges
        this.loroService.onPeersUpdated = (peers) => {
            this.connectedClients = peers;
            updateLoroState({ peers });
            
            // Legacy settings UI bridge
            const settingTab = (this.app as any).setting.lastTab;
            if (settingTab instanceof P2PSyncSettingTab) {
                settingTab.updatePeerList();
            }
        };

        this.loroService.onHistoryUpdated = (history, isDetached, currentFrontiers) => {
            updateLoroState({
                history,
                isDetached,
                currentFrontiers
            });
        };

        // 3. Initialize Networking & Sync (Heavy WASM init inside)
        try {
            await this.initializeP2P();
        } catch (e) {
            logger.error('Failed to initialize P2P Networking', e);
        }
        performance.mark('p2p-p2p-init-done');

        // 4. Register Post-Init Listeners (File Watchers)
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
            if (file instanceof TFile) {
                if (file.extension === 'md') {
                    this.loroService?.handleLocalModify(file);
                } else if (this.fileTransfer) {
                    this.fileTransfer.handleLocalFile(file);
                }
            }
        }));

        this.registerEvent(this.app.vault.on('create', (file) => {
            if (file instanceof TFile && this.fileTransfer) {
                this.fileTransfer.handleLocalFile(file);
            }
        }));

        // 5. GUI Extensions
        this.registerEditorExtension(buildCursorExtension(this));

        performance.mark('p2p-init-end');
        this.reportPerformance('Background Initialization', 'p2p-init-start', 'p2p-init-end');
        this.reportPerformance('Total Time to Ready', 'p2p-onload-start', 'p2p-init-end');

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
        await this.loroService.initialize();
        if (!this.loroService.doc) {
            logger.warn('P2P Initialization aborted: Loro doc is not loaded.');
            return;
        }

        docStore.set(this.loroService.doc);

        // Core syncing logic (Dynamic Imports)
        const { SecurityService } = await import('./security');
        const { ConfigSharingService } = await import('./services/config-sharing.service');
        const { S3SyncService } = await import('./services/s3-sync.service');
        const { FileTransferService } = await import('./services/file-transfer.service');

        this.security = new SecurityService(this.settings.secretKey);
        this.configSharing = new ConfigSharingService(this.loroService, this.security, this.settings, this.saveSettings.bind(this));
        this.s3Sync = new S3SyncService(this.settings, this.loroService, this.security, this.leaderElection);
        this.fileTransfer = new FileTransferService(this.app, this.loroService, this.settings, this.s3Sync);

        // Expose for console debugging
        (window as any).p2p = this.fileTransfer;

        await this.loroService.providerManager.initialize(this.loroService.doc, this.loroService.ephemeral);
        
        if (this.settings.enableMqttDiscovery) {
            await this.loroService.providerManager.connectStrategy('mqtt', roomName, this.settings);
        }

        this.configSharing.setupProviderActions();
        this.fileTransfer.initialize();
        
        // Lazy S3
        if (this.settings.enableS3Sync) {
            await this.s3Sync.initialize();
        }

        // Lazy Local Sync (Dynamic Imports)
        if (this.settings.enableLocalSync) {
            const { LocalServerService } = await import('./services/local-server.service');
            const { LocalNetworkHostElectionService } = await import('./services/local-network-host-election.service');
            
            this.localServer = new LocalServerService(this.settings);
            this.localHostElection = new LocalNetworkHostElectionService(this, this.loroService);
            await this.localHostElection.initialize();
        }

        // Initial Bridge state
        updateLoroState({
            roomName: this.settings.secretKey || 'default-room',
            status: 'connected'
        });
    }

    async reloadLocalStrategy() {
        if (!this.loroService?.doc) return;
        const roomName = this.settings.secretKey || 'default-room';
        await this.loroService.providerManager.disconnectStrategy('local');
        
        if (this.settings.enableLocalSync) {
            // Lazy instantiate if needed (Dynamic Imports)
            if (!this.localServer) {
                const { LocalServerService } = await import('./services/local-server.service');
                this.localServer = new LocalServerService(this.settings);
            }
            if (!this.localHostElection) {
                const { LocalNetworkHostElectionService } = await import('./services/local-network-host-election.service');
                this.localHostElection = new LocalNetworkHostElectionService(this, this.loroService);
                await this.localHostElection.initialize();
            }
            await this.loroService.providerManager.connectStrategy('local', roomName, this.settings);
        } else {
            // Stop server if it was running
            this.localServer?.stopServer();
            this.localHostElection?.destroy();
            this.localServer = null as any;
            this.localHostElection = null as any;
        }
    }

    async reloadMqttStrategy() {
        if (!this.loroService?.doc) return;
        const roomName = this.settings.secretKey || 'default-room';
        await this.loroService.providerManager.disconnectStrategy('mqtt');
        if (this.settings.enableMqttDiscovery) {
            await this.loroService.providerManager.connectStrategy('mqtt', roomName, this.settings);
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

    onunload() {
        this.loroService?.destroy();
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
}

// Code-config flags
export const ENABLE_QR_FUNCTIONALITY = false;