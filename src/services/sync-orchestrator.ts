import { App, Events } from 'obsidian';
import { LoroService } from './loro.service';
import { logger } from './logger.service';
import { IProviderManager, INoteBlobService, ISystemStateTracker, SystemState } from './interfaces';

/**
 * The 'Glue' class that orchestrates synchronization events between
 * decoupled services (NoteBlob, ProviderManager, and LoroService).
 */
export class SyncOrchestrator {
    constructor(
        private app: App,
        private events: Events,
        private loro: LoroService,
        private noteBlob: INoteBlobService,
        private providerManager: IProviderManager,
        private stateTracker: ISystemStateTracker,
        private noteReconciler: any // NoteReconciler
    ) {
        // Lightweight constructor
    }

    public initialize() {
        this.setupEventListeners();
    }

    private setupEventListeners() {
        // 1. Local Note Update -> Broadcast to Network
        this.events.on('note:local-update', (nodeId: string, update: Uint8Array) => {
            if (this.loro.isRemoteUpdate || this.stateTracker.getState() < SystemState.READY) return;
            
            logger.debug(`[SyncOrchestrator] Note Local Update: ${nodeId}`);
            this.providerManager.broadcastNoteUpdate(nodeId, update);
        });
        
        // --- Note Reconciliation (Two-Phase Handshake) ---

        // 3. Local Phase 1 Trigger -> Request note state from network
        this.events.on('note:reconcile-request', (nodeId: string, localVV: Uint8Array) => {
            if (this.stateTracker.getState() < SystemState.READY) return;
            
            logger.debug(`[SyncOrchestrator] Broadcasting reconcile-request for note ${nodeId}`);
            // Use multiplexed requestNoteSync to ask all peers for updates from our local VV
            this.providerManager.getStrategies().forEach(strategy => {
                if (strategy.isConnected() && strategy.provider) {
                    strategy.provider.requestNoteSync(nodeId, localVV);
                }
            });
        });

        // 4. Remote Phase 1 Response -> Inject into Reconciler
        this.events.on('note:reconcile-response', async (nodeId: string, delta: Uint8Array) => {
            if (this.stateTracker.getState() < SystemState.READY) return;
            
            logger.debug(`[SyncOrchestrator] Note reconcile-response received for ${nodeId}`);
            await this.noteReconciler.handleMergeResponse(nodeId, delta);
        });

        // 5. Remote Note Update Received -> Import into NoteBlob
        this.events.on('note:remote-update', async (nodeId: string, update: Uint8Array) => {
            if (this.stateTracker.getState() < SystemState.READY) return;
            try {
                this.loro.isRemoteUpdate = true;
                await this.noteBlob.importRemoteUpdate(nodeId, update);
                this.loro.applyToDisk();
            } catch (e) {
                logger.error(`[Orchestrator] Failed to import remote note update for ${nodeId}`, e);
            } finally {
                this.loro.isRemoteUpdate = false;
            }
        });

        // 3. Remote Sync Request -> Export from NoteBlob & Send Response
        this.events.on('note:sync-request', async (nodeId: string, remoteVV: Uint8Array, peerId: string, strategyId: string) => {
            if (this.stateTracker.getState() < SystemState.READY) return;
            try {
                const noteDoc = await this.noteBlob.getDoc(nodeId);
                if (!noteDoc) return;

                // Note: The specific VersionVector decoding logic is contained within the Loro-WASM scope,
                // normally handled by the caller or a utility.
                const strategy = this.providerManager.getStrategy(strategyId as any);
                if (strategy?.provider) {
                    // Logic from original LoroService.setupNoteSync
                    // @ts-ignore - The decoding happens in the provider usually, or we pass classes
                    const loroWasm = await import('loro-crdt') as any;
                    const decodedVV = loroWasm.VersionVector.decode(remoteVV);
                    const delta = noteDoc.export({ mode: 'update', from: decodedVV });

                    if (delta.length > 0) {
                        strategy.provider.sendNoteSyncResponse(nodeId, delta, peerId);
                    }
                }
            } catch (e) {
                logger.error(`[Orchestrator] Failed to handle note sync request for ${nodeId}`, e);
            }
        });

        // 4. Loro CRDT Update -> Broadcast to Network
        this.events.on('loro:local-update', (update: Uint8Array) => {
            if (this.stateTracker.getState() < SystemState.READY) return;
            
            this.providerManager.broadcast(update);
        });

        // 5. Loro History/UI Updates
        this.events.on('loro:history-updated', (history: any[], isDetached: boolean, frontiers: any[]) => {
            // These will be consumed by main.ts or UI stores
        });
    }
}
