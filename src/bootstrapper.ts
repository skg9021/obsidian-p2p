import { App, Plugin, Notice } from 'obsidian';
import { P2PSettings } from './settings';
import { logger } from './services/logger.service';
import { SecurityService } from './security';
import { LeaderElectionService } from './services/leader-election.service';
import { SystemState } from './services/interfaces';
import { SystemStateTracker } from './services/system-state-tracker';
import { NoteBlobService } from './services/note-blob.service';
import { IndexedDBBlobStorage } from './services/storage/indexed-db.storage';
import { LoroCore } from './services/loro/loro-core';
import { TreeIndexService } from './services/loro/tree-index.service';
import { ConflictResolver } from './services/loro/conflict-resolver';
import { VaultSyncService } from './services/loro/vault-sync.service';
import { PresenceService } from './services/loro/presence.service';
import { HistoryService } from './services/loro/history.service';
import { LoroService } from './services/loro.service';
import { ProviderManager } from './services/provider-manager.service';
import { SyncOrchestrator } from './services/sync-orchestrator';
import { FileTransferService } from './services/file-transfer.service';
import { VaultReconciler } from './services/transfer/vault-reconciler.service';
import { AssetProber } from './services/transfer/asset-prober.service';
import { ChunkEngine } from './services/transfer/chunk-engine.service';
import { S3FallbackManager } from './services/transfer/s3-fallback.service';
import { S3SyncService } from './services/s3-sync.service';

import { Container } from './utils/di-container';
import { ISystemLifecycle } from './services/interfaces/system-lifecycle';
import { TypedEventBus } from './utils/typed-event-bus';

/**
 * P2PBootstrapper: The Composition Root for the plugin.
 * Handles the phased initialization using a Dependency Injection Container
 * to prevent race conditions and eliminate spaghetti wiring.
 */
export class P2PBootstrapper {
    private container: Container;
    private stateTracker: SystemStateTracker;

    // We keep these public for backwards compatibility with main.ts and UI
    public noteBlob!: NoteBlobService;
    public loroCore!: LoroCore;
    public loroService!: LoroService;
    public providerManager!: ProviderManager;
    public syncOrchestrator!: SyncOrchestrator;
    public fileTransfer!: FileTransferService;

    constructor() {
        this.container = new Container();
        this.stateTracker = new SystemStateTracker();
    }

    private registerServices(plugin: Plugin, app: App, settings: P2PSettings, events: TypedEventBus) {
        const c = this.container;

        // Register Core Configs
        c.registerValue<App>('App', app);
        c.registerValue<Plugin>('Plugin', plugin);
        c.registerValue<P2PSettings>('P2PSettings', settings);
        c.registerValue<TypedEventBus>('TypedEventBus', events);
        c.registerValue<SystemStateTracker>(SystemStateTracker, this.stateTracker);

        // Register Storage
        c.registerFactory(IndexedDBBlobStorage, () => new IndexedDBBlobStorage());
        c.registerFactory(NoteBlobService, (c) => new NoteBlobService(
            c.resolve<App>('App'), 
            c.resolve<P2PSettings>('P2PSettings'), 
            c.resolve<TypedEventBus>('TypedEventBus'), 
            c.resolve(IndexedDBBlobStorage)
        ));
        
        // Register Loro Engine & Services
        c.registerFactory(LoroCore, () => new LoroCore());
        c.registerFactory(TreeIndexService, (c) => new TreeIndexService(c.resolve(LoroCore), c.resolve<P2PSettings>('P2PSettings')));
        c.registerFactory(ConflictResolver, (c) => new ConflictResolver(c.resolve(LoroCore), c.resolve<P2PSettings>('P2PSettings')));
        c.registerFactory(VaultSyncService, (c) => new VaultSyncService(
            c.resolve<App>('App'), c.resolve<Plugin>('Plugin'), c.resolve<P2PSettings>('P2PSettings'), 
            c.resolve(LoroCore), c.resolve(TreeIndexService), c.resolve(ConflictResolver), c.resolve(NoteBlobService)
        ));
        c.registerFactory(PresenceService, (c) => new PresenceService(c.resolve(LoroCore)));
        c.registerFactory(HistoryService, (c) => new HistoryService(c.resolve(LoroCore), c.resolve(PresenceService)));
        
        c.registerFactory(LoroService, (c) => new LoroService(
            c.resolve<App>('App'), c.resolve<Plugin>('Plugin'), c.resolve<P2PSettings>('P2PSettings'), c.resolve<TypedEventBus>('TypedEventBus'),
            c.resolve(LoroCore), c.resolve(TreeIndexService), c.resolve(VaultSyncService),
            c.resolve(ConflictResolver), c.resolve(PresenceService), c.resolve(HistoryService),
            c.resolve(ProviderManager)
        ));

        // Register Network & Orchestration
        c.registerFactory(ProviderManager, (c) => new ProviderManager(c.resolve<TypedEventBus>('TypedEventBus')));
        c.registerFactory(SyncOrchestrator, (c) => new SyncOrchestrator(
            c.resolve<App>('App'), c.resolve<TypedEventBus>('TypedEventBus'), c.resolve(LoroService), 
            c.resolve(NoteBlobService), c.resolve(ProviderManager), c.resolve(SystemStateTracker)
        ));
        
        c.registerFactory(SecurityService, (c) => new SecurityService(c.resolve<P2PSettings>('P2PSettings').secretKey));
        c.registerFactory(LeaderElectionService, (c) => new LeaderElectionService(c.resolve(LoroService), c.resolve(ProviderManager), c.resolve<TypedEventBus>('TypedEventBus')));

        // Register File Transfer dependencies
        c.registerFactory(VaultReconciler, (c) => new VaultReconciler(c.resolve<App>('App'), c.resolve(NoteBlobService)));
        c.registerFactory(AssetProber, (c) => new AssetProber(c.resolve(ProviderManager)));
        c.registerFactory(ChunkEngine, () => new ChunkEngine());
        c.registerFactory(S3FallbackManager, (c) => new S3FallbackManager(c.resolve<P2PSettings>('P2PSettings').enableS3Sync));
        c.registerFactory(S3SyncService, (c) => new S3SyncService(c.resolve<P2PSettings>('P2PSettings'), c.resolve(LoroService), c.resolve(SecurityService), c.resolve(LeaderElectionService)));
        
        c.registerFactory(FileTransferService, (c) => new FileTransferService(
            c.resolve<App>('App'), c.resolve(LoroService), c.resolve(ProviderManager), c.resolve(NoteBlobService),
            c.resolve<P2PSettings>('P2PSettings'), c.resolve(S3SyncService), c.resolve(VaultReconciler), 
            c.resolve(AssetProber), c.resolve(ChunkEngine), c.resolve(S3FallbackManager)
        ));
    }

    public async boot(plugin: Plugin, app: App, settings: P2PSettings, events: TypedEventBus) {
        logger.info('[Bootstrapper] Starting phased initialization via DI...');
        this.stateTracker.setState(SystemState.BOOTING);

        try {
            // PHASE 0: Instantiation
            this.registerServices(plugin, app, settings, events);
            
            // Resolve primary entry-point services
            this.noteBlob = this.container.resolve(NoteBlobService);
            this.loroCore = this.container.resolve(LoroCore);
            this.loroService = this.container.resolve(LoroService);
            this.providerManager = this.container.resolve(ProviderManager);
            this.syncOrchestrator = this.container.resolve(SyncOrchestrator);
            this.fileTransfer = this.container.resolve(FileTransferService);

            // Instantiate all to make sure singletons exist and we have instances for hooks
            const instances = this.container.getInstances();

            // PHASE 1: Infrastructure
            this.stateTracker.setState(SystemState.HYDRATING);
            const blobStorage = this.container.resolve(IndexedDBBlobStorage);
            await blobStorage.initialize();
            await this.noteBlob.initialize();
            
            // Trigger Lifecycle hooks
            for (const instance of instances) {
                if (typeof (instance as ISystemLifecycle).onInfrastructureReady === 'function') {
                    await (instance as ISystemLifecycle).onInfrastructureReady!();
                }
            }

            // PHASE 2: WASM
            try {
                const loro = await import('loro-crdt') as any;
                if (typeof loro.initLoro === 'function') await loro.initLoro();
                await this.loroCore.initialize(loro);
                this.loroService.initializeSubServices(loro);
                this.providerManager.setupLoro(this.loroCore.doc, this.loroCore.ephemeral);
                
                for (const instance of instances) {
                    if (typeof (instance as ISystemLifecycle).onCRDTLoaded === 'function') {
                        await (instance as ISystemLifecycle).onCRDTLoaded!(loro);
                    }
                }
            } catch (err) {
                throw new Error('Loro WASM engine could not be loaded.');
            }

            // PHASE 3: Reconciliation
            this.stateTracker.setState(SystemState.RECONCILING);
            const sync = this.container.resolve(VaultSyncService);
            await sync.auditDisk();
            
            for (const instance of instances) {
                if (typeof (instance as ISystemLifecycle).onReconcile === 'function') {
                    await (instance as ISystemLifecycle).onReconcile!();
                }
            }
            
            this.stateTracker.setState(SystemState.RECONCILED);

            // PHASE 4: Network
            this.stateTracker.setState(SystemState.READY);
            this.syncOrchestrator.initialize();
            this.fileTransfer.initialize();
            await this.providerManager.connectAll(settings.secretKey || 'p2p-default-room', settings);

            for (const instance of instances) {
                if (typeof (instance as ISystemLifecycle).onNetworkReady === 'function') {
                    await (instance as ISystemLifecycle).onNetworkReady!();
                }
            }

            logger.info('[Bootstrapper] Plugin READY');
        } catch (err: any) {
            this.stateTracker.setState(SystemState.BOOTING);
            logger.error('[Bootstrapper] Boot Failure', err);
            new Notice(`P2P Sync failed to start: ${err.message}`);
        }
    }

    public getStateTracker(): SystemStateTracker {
        return this.stateTracker;
    }

    public destroy() {
        const instances = this.container?.getInstances() || [];
        for (const instance of instances) {
            if (typeof (instance as ISystemLifecycle).onDestroy === 'function') {
                (instance as ISystemLifecycle).onDestroy!();
            }
        }
        
        this.providerManager?.disconnectAll();
        this.loroCore?.destroy();
        this.noteBlob?.destroy();
        this.container?.clear();
    }
}
