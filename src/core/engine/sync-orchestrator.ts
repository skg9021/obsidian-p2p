import { App, Events, EventRef } from 'obsidian';
import { decodeFrontiers, LoroDoc, VersionVector } from 'loro-crdt';
import { LoroService } from './loro.service';
import { logger } from './logger.service';
import { IProviderManager, INoteBlobService, ISystemStateTracker, SystemState, IDestroyable } from '../interfaces';
import { ReconciliationState } from '../reconciler/reconciliation-state';
import { ConflictResolver } from './conflict-resolver';
import { GreedyBatcher } from '../../utils/greedy-batcher';
import { DEV_CONFIG } from '../../dev-config';

/**
 * The 'Glue' class that orchestrates synchronization events between
 * decoupled services (NoteBlob, ProviderManager, and LoroService).
 */
export class SyncOrchestrator implements IDestroyable {
    private isDestroyed = false;
    private eventRefs: EventRef[] = [];
    private internalHandlers: Map<string, (...args: any[]) => void> = new Map();
    private noteBatcher: GreedyBatcher<{ nodeId: string, update: Uint8Array }>;

    /** Buffers incoming remote updates for the active note to prevent cursor jumping. */
    private remoteBuffer: Map<string, {
        updates: Uint8Array[],
        firstReceived: number
    }> = new Map();
    
    /** Tracks the last time the user made a local edit to a specific note. */
    private lastLocalEdit: Map<string, number> = new Map();
    
    /** Timer handle for checking the idle state of the active note. */
    private activeNoteIdleTimer: any = null;

    /**
     * Temporary buffer for note updates whose NodeID is not yet known to the structural root.
     * These "ghost" updates are held for up to 5 seconds.
     */
    private ghostBuffer: Map<string, {
        updates: Uint8Array[],
        timestamp: number
    }> = new Map();

    constructor(
        private app: App,
        private events: Events,
        private loro: LoroService,
        private noteBlob: INoteBlobService,
        private providerManager: IProviderManager,
        private stateTracker: ISystemStateTracker,
        private reconciler: { isStable: boolean, onStabilityChange(cb: () => void): void, forceApply(nodeId: string): void },
        private conflictResolver: ConflictResolver,
        private state: ReconciliationState
    ) {
        this.noteBatcher = new GreedyBatcher((batch) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            this.providerManager.broadcastNotePush(batch);
        }, DEV_CONFIG.network.greedyBatcherTimeMs);
    }

    /** Tracks outstanding note-level synchronization requests to prevent duplicates and enable timeout recovery. */
    private pendingNoteSyncs: Map<string, { 
        peerId: string, 
        timestamp: number, 
        stage: 'frontier' | 'vv' | 'snapshot',
        isActive: boolean 
    }> = new Map();

    private watchdogInterval: any = null;
    private conflictTimer: any = null;
    private healingInterval: any = null;

    public initialize() {
        this.setupEventListeners();
        
        // 0. PRIORITY LANE: Broadcast manifest when active note changes
        this.eventRefs.push(
            this.app.workspace.on('active-leaf-change', () => {
                if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
                logger.info('[SyncOrchestrator] Active leaf changed -> Triggering priority manifest broadcast');
                this.broadcastManifest();
            })
        );

        // Catch-up: If we missed the loro:sync-session-complete event because we weren't READY yet,
        // broadcast as soon as we transition to READY.
        this.stateTracker.onStateChange((state) => {
            if (state === SystemState.READY) {
                logger.info('[SyncOrchestrator] System READY -> Performing catch-up manifest broadcast');
                this.broadcastManifest();
            }
        });

        // If we're already READY for some reason (e.g. re-init), broadcast now
        if (this.stateTracker.getState() === SystemState.READY) {
            this.broadcastManifest();
        }

        this.startWatchdog();
        this.startHealingLoop();
    }

    public destroy(): void {
        this.isDestroyed = true;
        if (this.conflictTimer) clearTimeout(this.conflictTimer);
        if (this.watchdogInterval) clearInterval(this.watchdogInterval);
        if (this.healingInterval) clearInterval(this.healingInterval);
        this.noteBatcher.dispose();
        
        // Clean up Obsidian event listeners
        this.eventRefs.forEach(ref => this.app.workspace.offref(ref));
        
        // Clean up internal events
        for (const [name, handler] of this.internalHandlers) {
            this.events.off(name, handler);
        }
        this.internalHandlers.clear();
        this.eventRefs = [];
    }

    private startWatchdog() {
        this.watchdogInterval = setInterval(() => {
            if (this.isDestroyed) return;
            const now = Date.now();
            const activeNodeId = this.getActiveNodeId();

            // 1. Prune pending syncs
            for (const [nodeId, sync] of this.pendingNoteSyncs) {
                sync.isActive = nodeId === activeNodeId;
                const timeout = sync.isActive ? 10000 : 60000;

                if ((now - sync.timestamp) > timeout) {
                    logger.warn(`[SyncOrchestrator] Sync timeout (${sync.stage}) for ${nodeId.substring(0, 8)}. Cleaning up.`);
                    this.pendingNoteSyncs.delete(nodeId);
                }
            }

            // 2. Prune ghost buffer (5s TTL)
            for (const [nodeId, ghost] of this.ghostBuffer) {
                if ((now - ghost.timestamp) > 5000) {
                    logger.debug(`[SyncOrchestrator] Pruning expired ghost updates for ${nodeId.substring(0, 8)}`);
                    this.ghostBuffer.delete(nodeId);
                }
            }
        }, 5000);
    }

    private startHealingLoop() {
        if (this.healingInterval) clearInterval(this.healingInterval);
        
        this.healingInterval = setInterval(() => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            logger.info('[SyncOrchestrator] Triggering periodic healing manifest broadcast');
            this.broadcastManifest();
        }, DEV_CONFIG.network.healingIntervalMs);
    }

    private registerInternalEvent(name: string, handler: (...args: any[]) => void) {
        this.internalHandlers.set(name, handler);
        this.events.on(name, handler);
    }

    private setupEventListeners() {
        // 1. Manifest Handshake (Stage 1)
        this.registerInternalEvent('note:manifest-received', async (manifest: any, peerId: string) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            if (!manifest) return;
            
            for (const [nodeId, remote] of Object.entries(manifest) as [string, any][]) {
                // If we have ghost updates for this note, they are no longer ghosts!
                if (this.ghostBuffer.has(nodeId)) {
                    await this.flushGhostUpdates(nodeId);
                }

                const localMeta = await this.noteBlob.getNoteMeta(nodeId);
                if (!localMeta) continue; // Peer has a node we don't know about (wait for root CRDT)

                // If hashes match, we are potentially converged (frontiers might still differ)
                if (localMeta.hash === remote.hash) {
                    const localFrontiers = localMeta.frontiers;
                    if (localFrontiers && remote.frontiers) {
                        const remoteF = decodeFrontiers(remote.frontiers);
                        // In Loro v1.x, we should probably use VersionVector for precise comparison,
                        // but Frontiers check is a good fast path.
                        // For now, if frontiers differ, we request VV delta.
                        // (In a more advanced impl, we'd check if local includes remote)
                    }
                    continue;
                }

                // Hashes differ -> Initiate note-level reconciliation
                this.handleDivergence(nodeId, localMeta, remote, peerId);
            }
        });

        // 2. Note Request (Pull-based recovery)
        this.registerInternalEvent('note:request-received', async (nodeId: string, peerId: string) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            const doc = await this.noteBlob.getDoc(nodeId);
            const snapshot = doc.export({ mode: 'snapshot' });
            this.providerManager.sendNoteSnapshot(nodeId, snapshot, peerId);
        });

        // 3. Note Snapshot Received (Push-based)
        this.registerInternalEvent('note:snapshot-received', async (nodeId: string, snapshot: Uint8Array, peerId: string) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            logger.info(`[SyncOrchestrator] Snapshot received for ${nodeId.substring(0, 8)} from ${peerId}`);
            try {
                await this.noteBlob.importRemoteUpdate(nodeId, snapshot);
                await this.loro.refreshMetadataHash(nodeId);
                this.reconciler.forceApply(nodeId);
                this.loro.requestReconcile();
                this.pendingNoteSyncs.delete(nodeId);
            } catch (e) {
                logger.error(`[SyncOrchestrator] Failed to apply snapshot for ${nodeId}`, e);
            }
        });

        // 4. VV Request (Stage 2)
        this.registerInternalEvent('note:vv-request-received', async (nodeId: string, vv: Uint8Array, peerId: string) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            try {
                const doc = await this.noteBlob.getDoc(nodeId);
                const remoteVV = VersionVector.decode(vv);
                const update = doc.export({ mode: 'update', from: remoteVV });
                logger.info(`[SyncOrchestrator] Sending VV response for ${nodeId} to ${peerId} (${update.byteLength} bytes)`);
                this.providerManager.sendNoteVVRes(nodeId, update, peerId);
            } catch (err) {
                logger.error(`[SyncOrchestrator] Failed to send VV response for ${nodeId}`, err);
            }
        });

        // 4. VV Response (Stage 2 completion)
        this.registerInternalEvent('note:vv-response-received', async (nodeId: string, update: Uint8Array, peerId: string) => {
            if (this.isDestroyed) return;
            logger.info(`[SyncOrchestrator] Received VV response for ${nodeId} from ${peerId} (${update.byteLength} bytes)`);
            try {
                await this.noteBlob.importRemoteUpdate(nodeId, update);
                await this.loro.refreshMetadataHash(nodeId);
                this.reconciler.forceApply(nodeId);
                this.loro.requestReconcile();
                
                this.pendingNoteSyncs.delete(nodeId);
            } catch (err) {
                logger.error(`[SyncOrchestrator] Failed to import VV update for ${nodeId}`, err);
            }
        });

        // 7. Loro Global Update
        this.registerInternalEvent('loro:local-update', (update: Uint8Array) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            this.providerManager.broadcast(update);
        });

        // 7b. Note Local Update (Real-time Push)
        this.registerInternalEvent('note:local-update', (nodeId: string, update: Uint8Array) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            
            // Track local edit time for smoothness logic
            this.lastLocalEdit.set(nodeId, Date.now());
            this.scheduleActiveNoteCheck();

            this.noteBatcher.push({ nodeId, update });
        });

        // 7c. Note Push Received (Remote)
        this.registerInternalEvent('note:push-received', async (batches: Array<{ nodeId: string, update: Uint8Array }>) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            
            const activeNodeId = this.getActiveNodeId();
            
            for (const batch of batches) {
                // First check if we even know this note
                const meta = await this.noteBlob.getNoteMeta(batch.nodeId);
                if (!meta) {
                    this.bufferGhostUpdate(batch.nodeId, batch.update);
                    continue;
                }

                if (batch.nodeId === activeNodeId) {
                    // Active note - buffer it
                    this.bufferRemoteUpdate(batch.nodeId, batch.update);
                } else {
                    // Background note - apply immediately
                    await this.applyRemoteUpdate(batch.nodeId, batch.update);
                }
            }
            
            this.scheduleActiveNoteCheck();
        });

        // 8. Sync Complete
        this.registerInternalEvent('loro:sync-session-complete', async () => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            this.broadcastManifest();
            this.scheduleConflictResolution();
        });

        // 9. Reset Received
        this.registerInternalEvent('note:reset-received', async (nodeId: string, resetHash: string, snapshot: Uint8Array, peerId: string) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            logger.info(`[SyncOrchestrator] Reset received for ${nodeId.substring(0, 8)} from ${peerId}`);
            try {
                const localMeta = await this.noteBlob.getNoteMeta(nodeId);
                if (localMeta?.hash === resetHash) {
                    await this.noteBlob.importRemoteUpdate(nodeId, snapshot);
                    await this.loro.refreshMetadataHash(nodeId);
                    this.reconciler.forceApply(nodeId);
                    this.loro.requestReconcile();
                } else {
                    logger.warn(`[SyncOrchestrator] Reset hash mismatch for ${nodeId}. Ignoring reset.`);
                }
            } catch (e) {
                logger.error(`[SyncOrchestrator] Failed to handle reset for ${nodeId}`, e);
            }
        });
    }

    private async handleDivergence(nodeId: string, localMeta: any, remote: any, peerId: string) {
        // If we have no common ancestor (empty vv), we request a full snapshot
        const doc = await this.noteBlob.getDoc(nodeId);
        if (doc.version().encode().byteLength === 0) {
            if (this.pendingNoteSyncs.has(nodeId)) return;
            logger.info(`[SyncOrchestrator] Empty local state for ${nodeId.substring(0, 8)}. Requesting snapshot.`);
            this.pendingNoteSyncs.set(nodeId, { peerId, timestamp: Date.now(), stage: 'snapshot', isActive: true });
            this.providerManager.sendNoteRequest(nodeId, peerId);
            return;
        }

        // Detect total divergence (re-genesis)
        // If the peer claims a reset state, we might need to reset too if they are "authoritative"
        // For now, we use a simple heuristic: if hashes differ but frontiers are "far apart", we might need Stage 2
        
        // If the peer has the same hash but different frontiers, it's just a structural update needed
        if (localMeta.hash === remote.hash) return;

        // If local is empty but we have a hash, something is wrong -> Request snapshot
        if (!localMeta.hash && remote.hash) {
            this.providerManager.sendNoteRequest(nodeId, peerId);
            return;
        }

        if (this.pendingNoteSyncs.has(nodeId)) return;
        logger.info(`[SyncOrchestrator] Divergence detected for ${nodeId.substring(0, 8)}. Requesting VV delta.`);
        this.pendingNoteSyncs.set(nodeId, { peerId, timestamp: Date.now(), stage: 'vv', isActive: true });
        
        const localVV = doc.version().encode();
        logger.info(`[SyncOrchestrator] Sending VV request for ${nodeId} to ${peerId} (VV size: ${localVV.byteLength})`);
        this.providerManager.sendNoteVVReq(nodeId, localVV, peerId);
    }

    private getActiveNodeId(): string | undefined {
        const file = this.app.workspace.getActiveFile();
        if (!file) return undefined;
        return this.loro.getIDByPath(file.path);
    }

    private async broadcastManifest() {
        if (this.isDestroyed) return;
        try {
            await this.noteBlob.flushAll();
            const manifest = await this.noteBlob.buildManifest();
            this.providerManager.broadcastNoteManifest(manifest);
        } catch (e) {
            logger.error('[SyncOrchestrator] Failed to broadcast manifest', e);
        }
    }

    private bufferGhostUpdate(nodeId: string, update: Uint8Array) {
        let entry = this.ghostBuffer.get(nodeId);
        if (!entry) {
            entry = { updates: [], timestamp: Date.now() };
            this.ghostBuffer.set(nodeId, entry);
        }
        entry.updates.push(update);
    }

    private async flushGhostUpdates(nodeId: string) {
        const ghost = this.ghostBuffer.get(nodeId);
        if (!ghost) return;
        
        logger.info(`[SyncOrchestrator] Reconciling ${ghost.updates.length} ghost updates for ${nodeId.substring(0, 8)}`);
        
        const activeNodeId = this.getActiveNodeId();
        if (nodeId === activeNodeId) {
            for (const update of ghost.updates) {
                this.bufferRemoteUpdate(nodeId, update);
            }
        } else {
            for (const update of ghost.updates) {
                await this.applyRemoteUpdate(nodeId, update);
            }
        }
        
        this.ghostBuffer.delete(nodeId);
    }

    private bufferRemoteUpdate(nodeId: string, update: Uint8Array) {
        let entry = this.remoteBuffer.get(nodeId);
        if (!entry) {
            entry = { updates: [], firstReceived: Date.now() };
            this.remoteBuffer.set(nodeId, entry);
        }
        entry.updates.push(update);
    }

    private async applyRemoteUpdate(nodeId: string, update: Uint8Array) {
        try {
            await this.noteBlob.importRemoteUpdate(nodeId, update);
            await this.loro.refreshMetadataHash(nodeId);
            this.reconciler.forceApply(nodeId);
            this.loro.requestReconcile();
        } catch (e) {
            logger.error(`[SyncOrchestrator] SmoothSync: Failed to apply remote update for ${nodeId}`, e);
        }
    }

    private scheduleActiveNoteCheck() {
        if (this.activeNoteIdleTimer) return;
        
        this.activeNoteIdleTimer = setTimeout(() => {
            this.activeNoteIdleTimer = null;
            this.checkSmoothnessConvergence();
        }, 100);
    }

    private async checkSmoothnessConvergence() {
        if (this.isDestroyed || this.remoteBuffer.size === 0) return;
        
        const now = Date.now();
        const activeNodeId = this.getActiveNodeId();
        
        for (const [nodeId, buffer] of this.remoteBuffer.entries()) {
            const lastEdit = this.lastLocalEdit.get(nodeId) || 0;
            const idleTime = now - lastEdit;
            const timeSinceFirstUpdate = now - buffer.firstReceived;
            
            // CONVERGENCE RULES:
            // 1. If not active note, apply immediately (safety net)
            // 2. If idle for > 500ms, apply
            // 3. If first buffered update is > 2000ms old, force apply (heartbeat)
            
            const isIdle = idleTime > 500;
            const isHeartbeat = timeSinceFirstUpdate > 2000;
            const isNotActive = nodeId !== activeNodeId;
            
            if (isIdle || isHeartbeat || isNotActive) {
                logger.info(`[SyncOrchestrator] SmoothSync: Applying ${buffer.updates.length} buffered updates for ${nodeId.substring(0, 8)} (Idle: ${isIdle}, Heart: ${isHeartbeat})`);
                
                // Apply all buffered updates in order
                for (const update of buffer.updates) {
                    await this.applyRemoteUpdate(nodeId, update);
                }
                
                this.remoteBuffer.delete(nodeId);
            }
        }
        
        if (this.remoteBuffer.size > 0) {
            this.scheduleActiveNoteCheck();
        }
    }

    private scheduleConflictResolution() {
        if (this.conflictTimer) clearTimeout(this.conflictTimer);
        this.conflictTimer = setTimeout(async () => {
            if (this.isDestroyed) return;
            logger.info('[SyncOrchestrator] Running deferred conflict resolution pass');
            await this.conflictResolver.resolveSemanticConflicts();
        }, 5000);
    }
}
