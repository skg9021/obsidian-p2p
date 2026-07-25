import { App, Plugin, Events, Notice } from 'obsidian';
import { P2PSettings } from './settings';
import { logger } from './utils/logger';
import { SecurityService } from './security';
import { LeaderElectionService } from './core/engine/leader-election.service';
import { SystemState } from './core/interfaces';
import { SystemStateTracker } from './core/engine/system-state-tracker';
import { DocRepository } from './core/engine/doc-repository.service';
import { IndexedDBStorageProvider } from './adapters/storage/indexed-db.provider';
import { LoroCore } from './core/engine/loro-core';
import { ConflictResolver } from './core/engine/conflict-resolver';
import { PresenceService } from './core/engine/presence.service';
import { HistoryService } from './core/engine/history.service';
import { LoroService } from './core/engine/loro.service';
import { LoroIdentityManager } from './core/engine/loro-identity-manager';
import { NetworkManager } from './core/engine/network-manager.service';
import { TrysteroAdapter } from './adapters/network/trystero-adapter';
import { joinRoom as joinMqttRoom } from './mqtt-patched';
import { joinRoom as joinWebRTCRoom } from '@trystero-p2p/firebase';
import { joinRoom as joinLocalRoom } from './adapters/network/trystero-local-strategy';
import { SyncOrchestrator } from './core/engine/sync-orchestrator';
import { FileTransferService } from './core/engine/file-transfer.service';
import { VaultReconciler } from './core/reconciler/vault-reconciler.service';
import { ReconciliationState } from './core/reconciler/reconciliation-state';
import { TreeIndexService } from './core/engine/tree-index.service';
import { VaultFilter } from './core/reconciler/vault-filter';
import { ObsidianFileSystem } from './adapters/obsidian/obsidian-filesystem';
import { LoroSyncableDocument } from './adapters/obsidian/loro-syncable-document';
import { ObsidianVaultWatcher } from './adapters/obsidian/obsidian-vault-watcher';
import { AssetProber } from './core/engine/asset-prober.service';
import { ChunkEngine } from './core/engine/chunk-engine.service';
import { S3FallbackManager } from './adapters/storage/s3-fallback.service';
import { S3SyncService } from './adapters/storage/s3-sync.service';
import { ConfigSharingService } from './core/engine/config-sharing.service';
import { LocalServerService } from './adapters/network/local-server.service';
import { LocalNetworkHostElectionService } from './adapters/network/local-network-host-election.service';

/**
 * P2PBootstrapper: The Composition Root for the plugin.
 * Handles the phased, synchronous-to-asynchronous initialization
 * to prevent race conditions.
 */
export class P2PBootstrapper {
    private stateTracker: SystemStateTracker;

    // Service Instances
    /** Service for managing individual Markdown note CRDTs. */
    public noteBlob!: DocRepository;
    /** The core Loro document manager. */
    public loroCore!: LoroCore;
    /** High-level facade for CRDT and reconciliation operations. */
    public loroService!: LoroService;
    /** Manager for network adapters (WebRTC, MQTT, etc.). */
    public networkManager!: NetworkManager;
    /** Orchestrator for peer synchronization and handshakes. */
    public syncOrchestrator!: SyncOrchestrator;
    /** Service for large binary asset transfers. */
    public fileTransfer!: FileTransferService;
    /** Security and encryption service. */
    public security!: SecurityService;
    /** Service for leader election in shared networks. */
    public leaderElection!: LeaderElectionService;
    /** Service for S3-based fallback synchronization. */
    public s3Sync!: S3SyncService;
    /** Service for sharing configuration between peers. */
    public configSharing!: ConfigSharingService;
    /** Local HTTP/WebSocket server for peer discovery. */
    public localServer!: LocalServerService;
    /** Election service for local network hosting. */
    public localHostElection!: LocalNetworkHostElectionService;
    /** The syncable document instance. */
    public doc!: LoroSyncableDocument;
    /** Service for real-time presence data. */
    public presence!: PresenceService;
    /** Service for conflict resolution. */
    public conflict!: ConflictResolver;
    /** State tracking for reconciliation. */
    public reconciliationState!: ReconciliationState;
    /** Service for fast path lookups. */
    public treeIndex!: TreeIndexService;
    /** Service for local vault reconciliation. */
    public reconciler!: VaultReconciler;
    /** Filter for vault operations. */
    public filter!: VaultFilter;

    /**
     * Creates a new instance of the P2PBootstrapper.
     * Initializes the system state tracker and registers network adapters.
     * 
     * DESIGN DECISION:
     * We initialize the NetworkManager and register transport adapters synchronously here
     * (rather than in the async boot() method) to prevent race conditions during Obsidian's
     * workspace restoration. Early registration ensures that UI components and proxy getters 
     * in main.ts have a stable, non-null reference to the networking stack from the moment 
     * the plugin is loaded.
     */
    constructor(events: Events) {
        this.stateTracker = new SystemStateTracker();
        this.networkManager = new NetworkManager();
        
        // Register standard Trystero adapters
        this.networkManager.registerAdapter(new TrysteroAdapter('local', joinLocalRoom));
        this.networkManager.registerAdapter(new TrysteroAdapter('mqtt', joinMqttRoom));
        this.networkManager.registerAdapter(new TrysteroAdapter('webrtc', joinWebRTCRoom));
    }

    /**
     * Executes the phased initialization sequence for the plugin.
     * This follows a strict order: Instantiation -> Storage -> WASM -> Reconciliation -> Network.
     * 
     * @param plugin The Obsidian plugin instance.
     * @param app The Obsidian App instance.
     * @param settings The user settings for the plugin.
     * @param events The internal event bus for inter-service communication.
     * @throws Error if critical WASM or storage components fail to initialize.
     */
    public async boot(plugin: Plugin, app: App, settings: P2PSettings, events: Events) {
        logger.info('[Bootstrapper] Starting phased initialization...');
        this.stateTracker.setState(SystemState.BOOTING);

        try {
            // PHASE 0: Pure Instantiation (Synchronous, Lightweight)
            // No side effects allowed in constructors.
            
            const vaultId = LoroIdentityManager.getVaultId();
            const storageProvider = new IndexedDBStorageProvider(`p2p-note-blobs-${vaultId}`);
            this.noteBlob = new DocRepository(app, settings, events, storageProvider);
            
            this.loroCore = new LoroCore();
            
            // New Architecture Instantiation
            this.doc = new LoroSyncableDocument(this.loroCore, this.noteBlob);
            const fs = new ObsidianFileSystem(app);
            const watcher = new ObsidianVaultWatcher(app);
            this.treeIndex = new TreeIndexService(storageProvider);
            this.reconciliationState = new ReconciliationState(storageProvider);
            this.filter = new VaultFilter();
            this.reconciler = new VaultReconciler(app, fs, this.doc, this.reconciliationState, this.treeIndex, storageProvider, this.filter, watcher);

            this.presence = new PresenceService(this.loroCore);
            const history = new HistoryService(this.loroCore, this.presence);
            this.conflict = new ConflictResolver(this.loroCore, settings, this.noteBlob, this.reconciliationState);
            
            // LoroService Facade (passing reconciler for legacy compat during transition)
            this.loroService = new LoroService(app, plugin, settings, events, this.loroCore, this.reconciler, this.treeIndex, this.conflict, this.presence, history, storageProvider);
            
            this.syncOrchestrator = new SyncOrchestrator(app, events, this.loroService, this.noteBlob, this.networkManager, this.stateTracker, this.reconciler, this.conflict, this.reconciliationState, this.treeIndex);
            
            this.security = new SecurityService(settings.secretKey);
            this.leaderElection = new LeaderElectionService(this.loroService, this.networkManager, events);
            
            const chunkEngine = new ChunkEngine();
            const s3Fallback = new S3FallbackManager(settings.enableS3Sync);
            this.s3Sync = new S3SyncService(settings, this.loroService, this.security, this.leaderElection);
            
            this.fileTransfer = new FileTransferService(
                app, this.loroService, this.networkManager, this.noteBlob, settings, 
                this.s3Sync, this.reconciler, this.syncOrchestrator
            );
            this.syncOrchestrator.setFileTransfer(this.fileTransfer);

            this.configSharing = new ConfigSharingService(
                this.loroService,
                this.networkManager,
                this.security,
                settings,
                (s: Partial<P2PSettings>) => (plugin as any).saveSettings(s)
            );

            this.localServer = new LocalServerService(settings);
            this.localHostElection = new LocalNetworkHostElectionService(
                plugin as any,
                this.loroService,
                this.networkManager
            );

            // PHASE 1: Infrastructure & Storage
            this.stateTracker.setState(SystemState.HYDRATING);
            logger.info('[Bootstrapper] Initializing Storage Provider...');
            await storageProvider.initialize();
            
            logger.info('[Bootstrapper] Initializing Doc Repository...');
            await this.noteBlob.initialize();

            logger.info('[Bootstrapper] Initializing Tree Index Service...');
            await this.treeIndex.initialize();
            
            logger.info('[Bootstrapper] Hydrating Reconciliation State...');
            await this.reconciliationState.initialize();
            
            logger.info('[Bootstrapper] Infrastructure hydration complete.');
            
            // PHASE 2: WASM & CRDT Loading
            try {
                logger.info('[Bootstrapper] Loading Loro WASM engine...');
                const loro = await import('loro-crdt') as any;
                if (typeof loro.initLoro === 'function') {
                    logger.info('[Bootstrapper] Initializing Loro WASM runtime...');
                    await loro.initLoro();
                }
                
                logger.info('[Bootstrapper] Initializing Loro Core & Sub-services...');
                await this.loroService.initializeSubServices(loro, this.noteBlob);
                
                logger.info('[Bootstrapper] Initializing Syncable Document wiring...');

                
                logger.info('[Bootstrapper] Loading local registry snapshot...');
                await this.loroService.loadRegistrySnapshot();
                logger.info('[Bootstrapper] CRDT initialization complete.');

                // Initialize sync subscriptions and orchestrator listeners EARLY
                // to avoid missing loro:sync-session-complete events from fast connections.
                this.loroService.startSyncSubscriptions();
                this.syncOrchestrator.initialize();
            } catch (err) {
                logger.error('[Bootstrapper] WASM Load Failed', err);
                throw new Error('Loro WASM engine could not be loaded.');
            }

            // PHASE 3: Local Disk Reconciliation (Offline Mode)
            this.stateTracker.setState(SystemState.RECONCILING);
            logger.info('[Bootstrapper] Starting local file system audit...');
            await this.loroService.auditDisk();
            
            this.stateTracker.setState(SystemState.RECONCILED);
            logger.info('[Bootstrapper] Local data reconciled. UI Unlocked.');

            // PHASE 4: Network READY
            this.stateTracker.setState(SystemState.READY);
            this.doc.initialize();
            this.fileTransfer.initialize();

            if (settings.enableS3Sync) {
                try {
                    logger.info('[Bootstrapper] Initializing S3 Sync Service...');
                    await this.s3Sync.initialize();
                } catch (err) {
                    logger.error('[Bootstrapper] S3 Sync Initialization Failed', err);
                }
            }

            // LAZY GC: After stability settles and system is ready, purge unreferenced blobs
            this.reconciler.onStabilityChange(() => {
                if (this.reconciler.isStable) {
                    const activeIds = new Set(this.loroCore.getAllNodeIds());
                    this.noteBlob.garbageCollect(activeIds);
                }
            });
            
            this.networkManager.onPeerJoin(() => {
                this.configSharing.setupProviderActions();
            });

            if (settings.enableLocalSync) {
                try {
                    await this.localHostElection.initialize();
                } catch (err) {
                    logger.error('[Bootstrapper] Local Sync Initialization Failed', err);
                }
            }

            const roomName = settings.secretKey || 'p2p-default-room';

            // DO NOT call connectAll, as localHostElection manages the 'local' adapter
            if (settings.enableMqttDiscovery) {
                try {
                    await this.networkManager.getAdapter('mqtt')?.connect(roomName, settings);
                } catch (err) {
                    logger.error('[Bootstrapper] MQTT Adapter Connection Failed', err);
                }
            }

            if (settings.enableWebRtcSync) {
                try {
                    await this.networkManager.getAdapter('webrtc')?.connect(roomName, settings);
                } catch (err) {
                    logger.error('[Bootstrapper] WebRTC Adapter Connection Failed', err);
                    new Notice(`WebRTC Sync failed: ${err.message}`);
                }
            }

            logger.info('[Bootstrapper] Plugin READY');
        } catch (err) {
            this.stateTracker.setState(SystemState.BOOTING); // Reset/Error state
            logger.error('[Bootstrapper] Critical Boot Failure', err);
            new Notice(`P2P Sync failed to start: ${err.message}`);
        }
    }

    /**
     * Gets the system state tracker instance.
     * Useful for UI components to subscribe to initialization progress.
     * 
     * @returns The SystemStateTracker instance.
     */
    public getStateTracker(): SystemStateTracker {
        return this.stateTracker;
    }

    /**
     * Proxies the SystemStateTracker's ready promise.
     * External UI or eager components should `await` this before fetching data.
     */
    public waitUntilReady(): Promise<boolean> {
        return this.stateTracker.waitUntilReady();
    }

    /**
     * Performs a clean shutdown of all core services.
     * Disconnects network providers and releases Loro resources.
     */
    /**
     * Orchestrates a clean shutdown of all P2P services.
     * Crucial for Obsidian plugin unloading to prevent memory leaks and ghost listeners.
     */
    public async destroy() {
        logger.info('[Bootstrapper] Destroying all P2P engine services...');
        
        try {
            // High-level services first
            this.localHostElection?.destroy();
            this.localServer?.stopServer();
            this.s3Sync?.destroy();
            this.fileTransfer?.destroy();
            this.syncOrchestrator?.destroy();
            this.leaderElection?.destroy();
            this.loroService?.destroy();
            // Reconciliation components
            if (this.reconciler) this.reconciler.destroy();
            if (this.reconciliationState) this.reconciliationState.clear();
            if (this.presence) this.presence.destroy();

            // Core Loro and Storage
            if (this.doc) this.doc.destroy();
            
            // Network layer
            this.networkManager?.destroy();
            
            // Storage flush (critical)
            if (this.noteBlob) {
                logger.info('[Bootstrapper] Flushing storage blobs...');
                await this.noteBlob.destroy();
            }
            
            // Loro core shutdown (LoroService.destroy calls core.destroy)
            this.loroService?.destroy();
            
            logger.info('[Bootstrapper] P2P Engine successfully destroyed.');
        } catch (e) {
            logger.error('[Bootstrapper] Error during destruction', e);
        }
    }
}
