import { App, Plugin, TFile, Notice, debounce, Events } from 'obsidian';
import { P2PSettings, DEFAULT_SETTINGS } from './settings-types';
import { P2PSyncSettingTab } from './settings';
import { LoroService } from './core/engine/loro.service';
import { logger, updateLoggerSettings } from './utils/logger';
import { S3SyncService } from './adapters/storage/s3-sync.service';
import { LeaderElectionService } from './core/engine/leader-election.service';
import { SecurityService } from './security';
import { ConfigSharingService } from './core/engine/config-sharing.service';
import { buildCursorExtension } from './cursor-extension';
import { FileTransferService } from './core/engine/file-transfer.service';
import { LocalServerService } from './adapters/network/local-server.service';
import { PeerInfo } from './core/interfaces/p2p-types';
import { P2PSidebarView, VIEW_TYPE_P2P_SIDEBAR } from './ui/views/SidebarView';
import { HistoryDiffView, VIEW_TYPE_HISTORY_DIFF } from './ui/views/HistoryDiffView';
import { docStore, updateLoroState } from './ui/loroStore';
import { ENABLE_QR_FUNCTIONALITY } from './settings-types';
import { DocRepository } from './core/engine/doc-repository.service';
import { SyncOrchestrator } from './core/engine/sync-orchestrator';
import { P2PBootstrapper } from './bootstrapper';
import { LoroIdentityManager } from './core/engine/loro-identity-manager';
import { SystemState } from './core/interfaces';

export default class P2PSyncPlugin extends Plugin {
    settings: P2PSettings;
    bootstrapper: P2PBootstrapper;
    
    // Core Services (Proxies from bootstrapper for backward compatibility/UI access)
    public get events() { return this.bootstrapper?.loroService?.events; }
    public get loroService() { return this.bootstrapper?.loroService; }
    public get docRepository() { return this.bootstrapper?.noteBlob; }
    public get networkManager() { return this.bootstrapper?.networkManager; }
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

        // Initialize Identity with Vault-specific context
        const vaultId = this.generateVaultId();
        LoroIdentityManager.setVaultId(vaultId);
        
        await this.loadSettings();
        performance.mark('p2p-settings-loaded');
        
        updateLoggerSettings(this.settings);
        performance.mark('p2p-logger-ready');

        // 1. UI Registration
        this.registerView(
            VIEW_TYPE_P2P_SIDEBAR,
            (leaf) => new P2PSidebarView(leaf, this)
        );

        this.registerView(
            VIEW_TYPE_HISTORY_DIFF,
            (leaf) => new HistoryDiffView(leaf, this)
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
                    logger.info(this.loroService.dumpTree());
                    new Notice('Loro Tree dumped to console (Ctrl+Shift+I)');
                }
            }
        });

        this.addCommand({
            id: 'p2p-print-peers',
            name: 'P2P: Print all discovery peers (Console)',
            callback: () => {
                if (this.networkManager) {
                    const peers = this.networkManager.getPeers();
                    logger.info('--- P2P Discovery Peers ---');
                    if (peers.length === 0) logger.info('No peers discovered.');
                    peers.forEach(p => {
                        const adapterId = p.adapterId.toUpperCase();
                        const name = this.bootstrapper?.presence?.getPeerName(p.peerId) || 'Unknown';
                        logger.info(`[${adapterId}] ${name} @ ${p.peerId}`);
                    });
                    new Notice(`Printed ${peers.length} peers to console (Ctrl+Shift+I)`);
                }
            }
        });

        this.addCommand({
            id: 'p2p-print-connections',
            name: 'P2P: Print active transport status (Console)',
            callback: () => {
                if (this.networkManager) {
                    logger.info('--- Network Adapter Status ---');
                    this.networkManager.getAdapters().forEach(a => {
                        logger.info(`[${a.id.toUpperCase()}] status: ${a.getStatus()}, peers: ${a.getPeers().length}`);
                    });
                    new Notice(`Printed network status to console`);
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
                    await this.loroService.fullReset(this.docRepository, this.fileTransfer);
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
            logger.info(`[P2P Perf] ${label}: ${measure.duration.toFixed(2)}ms`);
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

        this.events.on('loro:doc-replaced', (newCore: any) => {
            logger.warn('[Core] CRDT Document replaced. Transports will continue with new core.');
            this.fileTransfer?.initialize(); // Refresh registry references
            docStore.set(newCore.doc);
        });

        this.events.on('loro:history-updated', () => {
            this.refreshHistory();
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

        // 3. Editor Extensions
        this.registerEditorExtension(buildCursorExtension(this));

        logger.info('[Main] Persistent plugin events wired.');
    }

    async activateView() {
        const { workspace } = this.app;
        let leaf = workspace.getLeavesOfType(VIEW_TYPE_P2P_SIDEBAR)[0];
        
        if (!leaf) {
            // Create a new leaf in the right sidebar if it doesn't exist
            leaf = workspace.getRightLeaf(false);
            if (leaf) {
                await leaf.setViewState({
                    type: VIEW_TYPE_P2P_SIDEBAR,
                    active: true,
                });
            }
        }

        if (leaf) {
            workspace.revealLeaf(leaf);
            logger.debug('[Ribbon] Revealed P2P Sidebar');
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
        logger.debug(`[Main] Refreshing history. Active file: ${activeFile?.path || 'none'}`);
        
        if (activeFile && activeFile.extension === 'md' && this.docRepository && this.loroService) {
            const nodeId = this.loroService.getIDByPath(activeFile.path);
            logger.debug(`[Main] NodeId for active file: ${nodeId}`);
            if (nodeId) {
                const noteDoc = await this.docRepository.getDoc(nodeId);
                if (noteDoc) {
                    patch.history = this.loroService.getCollatedHistory(noteDoc);
                    logger.debug(`[Main] Collated history sessions: ${patch.history.length}`);
                    patch.isDetached = this.loroService.getIsDetached(noteDoc);
                    patch.historyTitle = `History: ${activeFile.name}`;
                    patch.currentDoc = noteDoc;
                    patch.currentNodeId = nodeId;
                    patch.currentFrontiers = noteDoc.frontiers();
                }
            }
        } else if (this.loroService) {
            // Fallback to global history if no file is active
            patch.history = this.loroService.getCollatedHistory();
            patch.isDetached = this.loroService.isDetached;
            patch.historyTitle = 'Global Activity';
            patch.currentDoc = this.loroService.doc;
            patch.currentNodeId = null;
            patch.currentFrontiers = this.loroService.doc.frontiers();
        }

        updateLoroState(patch);
        this.updateStatusBar(this.fileTransfer.getStatusSummary());
    }

    async reloadLocalStrategy() {
        if (!this.loroService?.doc || !this.bootstrapper) return;
        const roomName = this.settings.secretKey || 'default-room';
        
        await this.networkManager?.getAdapter('local')?.disconnect();
        
        if (this.settings.enableLocalSync) {
            // These should already be instantiated by the bootstrapper
            if (this.localHostElection) {
                await this.localHostElection.startElection();
            }
            // networkManager.connect will be called by localHostElection or manually
            await this.networkManager?.getAdapter('local')?.connect(roomName, this.settings);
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
        if (!this.loroService?.doc || !this.networkManager) return;
        const roomName = this.settings.secretKey || 'default-room';
        await this.networkManager.getAdapter('mqtt')?.disconnect();
        if (this.settings.enableMqttDiscovery) {
            await this.networkManager.getAdapter('mqtt')?.connect(roomName, this.settings);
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
        if (this.bootstrapper?.s3Sync) {
            try {
                await this.bootstrapper.s3Sync.onAppClose();
            } catch (e) {
                logger.error('[Main] Failed to run S3 onAppClose during onunload', e);
            }
        }
        if (this.bootstrapper) {
            await this.bootstrapper.destroy();
        }
        logger.info('P2P Sync Plugin unloaded');
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
        
        // Sync with LoroIdentityManager (Device Specific Identity)
        const stableName = LoroIdentityManager.getOrCreateDeviceName();
        // If settings name is default or empty, use the stable one
        if (!this.settings.deviceName || this.settings.deviceName.startsWith('Obsidian-Device-')) {
            this.settings.deviceName = stableName;
            await this.saveData(this.settings);
        }
    }

    async saveSettings(patch?: Partial<P2PSettings>) {
        const oldDeviceName = this.settings.deviceName;
        if (patch) {
            this.settings = Object.assign({}, this.settings, patch);
        }
        await this.saveData(this.settings);
        updateLoggerSettings(this.settings);

        // If device name changed, sync with IdentityManager and PresenceService
        if (this.settings.deviceName !== oldDeviceName && this.loroService) {
            logger.info(`[Main] Device name changed from "${oldDeviceName}" to "${this.settings.deviceName}". Updating presence.`);
            LoroIdentityManager.setDeviceName(this.settings.deviceName);
            this.loroService.updatePresence({
                name: this.settings.deviceName
            });
        }
    }

    async confirmReset(): Promise<boolean> {
        return window.confirm("DANGER: WIPE SYNC STATE?\n\nThis will clear all CRDT metadata and IndexedDB caches. Physical files will NOT be deleted, but sync history will be LOST and the vault will be re-indexed.\n\nContinue?");
    }

    /**
     * Generates a stable, unique ID for the current vault to ensure 
     * identity isolation when running multiple instances on one device.
     */
    private generateVaultId(): string {
        // Use appId if available (standard in modern Obsidian), fallback to path hash
        if ((this.app as any).appId) {
            return (this.app as any).appId;
        }

        const path = (this.app.vault.adapter as any).getBasePath?.() || this.app.vault.getName();
        let hash = 0;
        for (let i = 0; i < path.length; i++) {
            const char = path.charCodeAt(i);
            hash = ((hash << 5) - hash) + char;
            hash = hash & hash; // Convert to 32bit integer
        }
        return 'v' + Math.abs(hash).toString(36);
    }
}