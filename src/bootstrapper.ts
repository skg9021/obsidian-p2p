import { App, Plugin, Events, Notice } from 'obsidian';
import { P2PSettings } from './settings';
import { logger } from './core/engine/logger.service';
import { SecurityService } from './security';
import { LeaderElectionService } from './core/engine/leader-election.service';
import { SystemState } from './core/interfaces';
import { SystemStateTracker } from './core/engine/system-state-tracker';
import { NoteBlobService } from './core/engine/note-blob.service';
import { IndexedDBBlobStorage } from './adapters/storage/indexed-db.storage';
import { LoroCore } from './core/engine/loro-core';
import { ConflictResolver } from './core/engine/conflict-resolver';
import { PresenceService } from './core/engine/presence.service';
import { HistoryService } from './core/engine/history.service';
import { LoroService } from './core/engine/loro.service';
import { ProviderManager } from './core/engine/provider-manager.service';
import { LocalStrategy } from './adapters/network/local-strategy';
import { MqttStrategy } from './adapters/network/mqtt-strategy';
import { SyncOrchestrator } from './core/engine/sync-orchestrator';
import { FileTransferService } from './core/engine/file-transfer.service';
import { VaultReconciler } from './core/reconciler/vault-reconciler.service';
import { ReconciliationState } from './core/reconciler/reconciliation-state';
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
    public noteBlob!: NoteBlobService;
    /** The core Loro document manager. */
    public loroCore!: LoroCore;
    /** High-level facade for CRDT and reconciliation operations. */
    public loroService!: LoroService;
    /** Manager for network strategies (Local, MQTT, etc.). */
    public providerManager!: ProviderManager;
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

    /**
     * Creates a new instance of the P2PBootstrapper.
     * Initializes the system state tracker to the default state and registers network strategies.
     * 
     * DESIGN DECISION:
     * We initialize the ProviderManager and register network strategies synchronously here
     * (rather than in the async boot() method) to prevent race conditions during Obsidian's
     * workspace restoration. Obsidian often recreates Views (like the P2P Sidebar) immediately
     * after onload(), potentially before onLayoutReady() triggers. Early registration ensures 
     * that UI components and proxy getters in main.ts have a stable, non-null reference to 
     * the networking stack from the moment the plugin is loaded.
     */
    constructor(events: Events) {
        this.stateTracker = new SystemStateTracker();
        this.providerManager = new ProviderManager(events);
        this.providerManager.registerStrategy(new LocalStrategy());
        this.providerManager.registerStrategy(new MqttStrategy());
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
            
            const blobStorage = new IndexedDBBlobStorage();
            this.noteBlob = new NoteBlobService(app, settings, events, blobStorage);
            
            this.loroCore = new LoroCore();
            
            // New Architecture Instantiation
            const doc = new LoroSyncableDocument(this.loroCore, this.noteBlob);
            const fs = new ObsidianFileSystem(app);
            const watcher = new ObsidianVaultWatcher(app);
            const state = new ReconciliationState(this.noteBlob);
            const filter = new VaultFilter();
            const reconciler = new VaultReconciler(app, fs, doc, state, filter, watcher);

            const presence = new PresenceService(this.loroCore);
            const history = new HistoryService(this.loroCore, presence);
            const conflict = new ConflictResolver(this.loroCore, settings, this.noteBlob, state);
            
            // LoroService Facade (passing reconciler for legacy compat during transition)
            this.loroService = new LoroService(app, plugin, settings, events, this.loroCore, reconciler, conflict, presence, history);
            
            this.syncOrchestrator = new SyncOrchestrator(app, events, this.loroService, this.noteBlob, this.providerManager, this.stateTracker, reconciler, conflict, state);
            
            this.security = new SecurityService(settings.secretKey);
            this.leaderElection = new LeaderElectionService(this.loroService, this.providerManager, events);
            
            const prober = new AssetProber(this.providerManager);
            const chunkEngine = new ChunkEngine();
            const s3Fallback = new S3FallbackManager(settings.enableS3Sync);
            this.s3Sync = new S3SyncService(settings, this.loroService, this.security, this.leaderElection);
            
            this.fileTransfer = new FileTransferService(
                app, this.loroService, this.providerManager, this.noteBlob, settings, 
                this.s3Sync, reconciler
            );

            this.configSharing = new ConfigSharingService(
                this.loroService,
                this.providerManager,
                this.security,
                settings,
                (s: Partial<P2PSettings>) => (plugin as any).saveSettings(s)
            );

            this.localServer = new LocalServerService(settings);
            this.localHostElection = new LocalNetworkHostElectionService(
                plugin as any,
                this.loroService,
                this.providerManager
            );

            // PHASE 1: Infrastructure & Storage
            this.stateTracker.setState(SystemState.HYDRATING);
            logger.info('[Bootstrapper] Initializing Blob Storage...');
            await blobStorage.initialize();
            
            logger.info('[Bootstrapper] Initializing Note Blob Service...');
            await this.noteBlob.initialize();
            
            logger.info('[Bootstrapper] Hydrating Reconciliation State...');
            await state.initialize();
            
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
                await this.loroService.initializeSubServices(loro);
                
                logger.info('[Bootstrapper] Initializing Syncable Document wiring...');
                doc.initialize();
                
                logger.info('[Bootstrapper] Loading local registry snapshot...');
                await this.loroService.loadRegistrySnapshot();
                logger.info('[Bootstrapper] CRDT initialization complete.');
                this.providerManager.setupLoro(this.loroCore, this.loroCore.ephemeral);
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
            this.loroService.startSyncSubscriptions();
            this.syncOrchestrator.initialize();
            this.fileTransfer.initialize();

            // LAZY GC: After stability settles and system is ready, purge unreferenced blobs
            reconciler.onStabilityChange(() => {
                if (reconciler.isStable) {
                    const activeIds = new Set(this.loroCore.getAllNodeIds());
                    this.noteBlob.garbageCollect(activeIds);
                }
            });
            
            this.providerManager.onPeersUpdated(() => {
                this.configSharing.setupProviderActions();
            });

            if (settings.enableLocalSync) {
                await this.localHostElection.initialize();
            }

            // DO NOT call connectAll, as localHostElection manages the 'local' strategy
            if (settings.enableMqttDiscovery) {
                await this.providerManager.connectStrategy('mqtt', settings.secretKey || 'p2p-default-room', settings);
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
    public async destroy() {
        this.providerManager?.destroy();
        this.syncOrchestrator?.destroy();
        this.loroCore?.destroy();
        if (this.noteBlob) await this.noteBlob.destroy();
        this.loroService?.destroy();
    }
}
