import { App, Plugin, PluginSettingTab, Setting, TFile, TAbstractFile, Notice, debounce } from 'obsidian';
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
        await this.loadSettings();
        updateLoggerSettings(this.settings);

        // 0. Initialize Loro WASM
        // Loro WASM is initialized synchronously via esbuild loader patch

        // 1. Core Services Initialization
        this.loroService = new LoroService(this.app, this.settings);
        this.security = new SecurityService(this.settings.secretKey);
        this.leaderElection = new LeaderElectionService(this.loroService);

        this.loroService.onPeersUpdated = (peers) => {
            this.connectedClients = peers;
            // Trigger settings UI update if open
            const settingTab = (this.app as any).setting.lastTab;
            if (settingTab instanceof P2PSyncSettingTab) {
                settingTab.updatePeerList();
            }
        };

        // 2. Peripheral Services
        this.s3Sync = new S3SyncService(this.settings, this.loroService, this.security, this.leaderElection);
        this.configSharing = new ConfigSharingService(this.loroService, this.security, this.settings, this.saveSettings.bind(this));
        this.fileTransfer = new FileTransferService(this.app, this.loroService, this.settings, this.s3Sync);
        this.localServer = new LocalServerService(this.settings);
        this.localHostElection = new LocalNetworkHostElectionService(this, this.loroService);

        // Sidebar View Registration
        this.registerView(
            VIEW_TYPE_P2P_SIDEBAR,
            (leaf) => new P2PSidebarView(leaf, this)
        );

        this.addRibbonIcon('history', 'P2P History & Rooms', () => {
            this.activateView();
        });

        // Command to open sidebar
        this.addCommand({
            id: 'open-p2p-history-sidebar',
            name: 'Open P2P History & Rooms',
            callback: () => this.activateView()
        });

        // Bridge Loro State to Svelte (deferred until initialized)
        updateLoroState({
            roomName: this.settings.secretKey || 'default-room',
            status: 'connecting'
        });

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


        // 3. Initialize Networking & Sync
        await this.initializeP2P();

        // 4. File Watchers for Loro
        this.registerEvent(this.app.vault.on('modify', (file) => this.loroService.handleLocalModify(file)));
        this.registerEvent(this.app.vault.on('delete', (file) => this.loroService.handleLocalDelete(file)));
        this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
            if (file instanceof TFile) {
                this.loroService.handleLocalModify(file);
            }
        }));

        // 5. File Transfers
        this.registerEvent(this.app.vault.on('create', (file) => {
            if (file instanceof TFile) this.fileTransfer.handleLocalFile(file);
        }));

        // 6. GUI Extensions
        this.registerEditorExtension(buildCursorExtension(this));

        // 7. Settings Tab
        this.addSettingTab(new P2PSyncSettingTab(this.app, this));

        logger.info('Loro P2P Sync Plugin loaded');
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
            logger.warn('P2P Initialization aborted: Loro doc is not loaded. Please make sure to download the plugin release assets (e.g. WASM).');
            return;
        }

        docStore.set(this.loroService.doc);

        await this.loroService.providerManager.initialize(this.loroService.doc, this.loroService.ephemeral);
        
        if (this.settings.enableMqttDiscovery) {
            await this.loroService.providerManager.connectStrategy('mqtt', roomName, this.settings);
        }

        this.configSharing.setupProviderActions();
        this.fileTransfer.initialize();
        
        if (this.settings.enableS3Sync) {
            await this.s3Sync.initialize();
        }

        await this.localHostElection.initialize();
    }

    async reloadLocalStrategy() {
        if (!this.loroService.doc) return;
        const roomName = this.settings.secretKey || 'default-room';
        await this.loroService.providerManager.disconnectStrategy('local');
        if (this.settings.enableLocalSync) {
            await this.loroService.providerManager.connectStrategy('local', roomName, this.settings);
        }
    }

    async reloadMqttStrategy() {
        if (!this.loroService.doc) return;
        const roomName = this.settings.secretKey || 'default-room';
        await this.loroService.providerManager.disconnectStrategy('mqtt');
        if (this.settings.enableMqttDiscovery) {
            await this.loroService.providerManager.connectStrategy('mqtt', roomName, this.settings);
        }
    }

    public requestConfigFromPeer(peerId: string) {
        this.configSharing.requestConfig(peerId);
    }

    public shareConfigWithPeer(peerId: string) {
        this.configSharing.shareConfig(peerId);
    }

    public getRoomName(): string {
        return this.settings.secretKey || 'default-room';
    }

    onunload() {
        this.loroService.destroy();
        this.s3Sync.destroy();
        this.leaderElection.destroy();
        this.localServer.stopServer();
        this.localHostElection.destroy();
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
        updateLoggerSettings(this.settings);
    }
}