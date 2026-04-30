import { App, Events } from 'obsidian';
import { decodeFrontiers, LoroDoc } from 'loro-crdt';
import { LoroService } from './loro.service';
import { logger } from './logger.service';
import { IProviderManager, INoteBlobService, ISystemStateTracker, SystemState, IDestroyable } from '../interfaces';
import { ReconciliationState } from '../reconciler/reconciliation-state';
import { ConflictResolver } from './conflict-resolver';

/**
 * The 'Glue' class that orchestrates synchronization events between
 * decoupled services (NoteBlob, ProviderManager, and LoroService).
 */
export class SyncOrchestrator {
    private isDestroyed = false;
    private eventRefs: EventRef[] = [];
    private internalHandlers: Map<string, (...args: any[]) => void> = new Map();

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
        // Lightweight constructor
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

    public initialize() {
        this.setupEventListeners();
    }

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
    }

    public destroy(): void {
        this.isDestroyed = true;
        if (this.conflictTimer) clearTimeout(this.conflictTimer);
        if (this.watchdogInterval) clearInterval(this.watchdogInterval);
        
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

            for (const [nodeId, sync] of this.pendingNoteSyncs) {
                sync.isActive = nodeId === activeNodeId;
                const timeout = sync.isActive ? 10000 : 60000;

                if ((now - sync.timestamp) > timeout) {
                    logger.warn(`[SyncOrchestrator] Sync timeout (${sync.stage}) for ${nodeId.substring(0, 8)}. Cleaning up.`);
                    this.pendingNoteSyncs.delete(nodeId);
                }
            }
        }, 5000);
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
            
            logger.debug(`[SyncOrchestrator] Note Remote Update received for: ${nodeId.substring(0, 8)} (${update.byteLength} bytes)`);
            try {
                await this.noteBlob.importRemoteUpdate(nodeId, update);
                this.loro.requestReconcile();
            } catch (e) {
                logger.error(`[SyncOrchestrator] Failed to import remote update for ${nodeId}`, e);
            }
        });
        
        // --- Note Manifest Handshake ---

        /**
         * Handles a remote peer's note manifest.
         * For each note in the manifest:
         *   - If frontiers match → skip (already in sync).
         *   - If hash matches but frontiers differ → skip merge (identical content, different history).
         *   - If hash differs and frontiers differ → export missing delta and send via n-upd.
         */
        this.events.on('note:manifest-received', async (
            manifest: Map<string, { hash: string, frontiers: Uint8Array }>,
            peerId: string,
            strategyId: string
        ) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;

            // --- PHASED SYNC GATE ---
            // If the reconciler is busy with structural changes, wait for it to stabilize
            // before we start pulling blobs for potentially duplicate nodes.
            if (!this.reconciler.isStable) {
                logger.info('[SyncOrchestrator] Deferring manifest processing: Reconciler is unstable');
                this.reconciler.onStabilityChange(() => {
                    this.events.trigger('note:manifest-received', manifest, peerId, strategyId);
                });
                return;
            }

            logger.info(`[SyncOrchestrator] Received note manifest from ${peerId} (${manifest.size} entries)`);

            for (const [nodeId, remoteMeta] of manifest) {
                if (this.isDestroyed) return;
                try {
                    const localMeta = await this.noteBlob.getNoteMeta(nodeId);
                    if (this.isDestroyed) return;

                    // Case 1: We don't have this note at all → request full snapshot
                    if (!localMeta) {
                        logger.info(`[SyncOrchestrator] Note ${nodeId.substring(0, 8)} missing locally. Requesting snapshot from ${peerId}`);
                        const strategy = this.providerManager.getStrategy(strategyId as any);
                        if (strategy?.provider && typeof strategy.provider.sendNoteRequest === 'function') {
                            strategy.provider.sendNoteRequest(nodeId, peerId);
                        }
                        continue;
                    }

                    // Case 2: Frontiers match → fully in sync, skip
                    if (this.frontiersEqual(localMeta.frontiers, remoteMeta.frontiers)) {
                        continue;
                    }

                    // Case 3: Hash matches but frontiers differ → Adopt Frontiers (Snapshot Reset)
                    if (localMeta.hash === remoteMeta.hash) {
                        // Deterministic leader: lower peer_id sends the reset
                        const localPeerId = this.loro.peerIdStr;
                        if (localPeerId < peerId) {
                            logger.info(`[SyncOrchestrator] Note ${nodeId}: hash match, sending canonical reset to ${peerId}`);
                            const freshDoc = new LoroDoc();
                            freshDoc.getText('text').update(
                                (await this.noteBlob.getDoc(nodeId)).getText('text').toString()
                            );
                            freshDoc.commit();
                            const snapshot = freshDoc.export({ mode: 'snapshot' });
                            
                            const strategy = this.providerManager.getStrategy(strategyId as any);
                            if (strategy?.provider && typeof (strategy.provider as any).sendNoteResetTo === 'function') {
                                (strategy.provider as any).sendNoteResetTo(nodeId, localMeta.hash, snapshot, peerId);
                            }
                        } else {
                            logger.debug(`[SyncOrchestrator] Note ${nodeId}: hash match, waiting for reset from ${peerId}`);
                        }
                        continue;
                    }

                    // Case 4: Both differ → export delta and send
                    logger.info(`[SyncOrchestrator] Note ${nodeId.substring(0, 8)}: diverged (LocalHash: ${localMeta.hash.substring(0, 8)}, RemoteHash: ${remoteMeta.hash.substring(0, 8)}). Exporting delta for ${peerId}`);
                    const localDoc = await this.noteBlob.getDoc(nodeId);
                    const remoteFrontiers = decodeFrontiers(remoteMeta.frontiers);
                    const remoteVV = localDoc.frontiersToVV(remoteFrontiers);
                    const delta = localDoc.export({ mode: 'update', from: remoteVV });

                    if (delta.byteLength > 0) {
                        const strategy = this.providerManager.getStrategy(strategyId as any);
                        if (strategy?.provider) {
                            strategy.provider.broadcastNoteUpdate(nodeId, delta);
                        }
                    }
                } catch (e) {
                    logger.error(`[SyncOrchestrator] Manifest diff failed for note ${nodeId}`, e);
                }
            }
        });

        // 4. Fulfill incoming snapshot requests for missing notes
        this.events.on('note:snapshot-requested', async (nodeId: string, peerId: string, strategyId: string) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            logger.info(`[SyncOrchestrator] Peer ${peerId} requested snapshot for missing note ${nodeId}`);
            try {
                const doc = await this.noteBlob.getDoc(nodeId);
                const snapshot = doc.export({ mode: 'snapshot' });
                const strategy = this.providerManager.getStrategy(strategyId as any);
                if (strategy?.provider && typeof strategy.provider.sendNoteSnapshot === 'function') {
                    strategy.provider.sendNoteSnapshot({ nodeId, snapshot }, peerId);
                }
            } catch (e) {
                logger.error(`[SyncOrchestrator] Failed to fulfill snapshot request for ${nodeId}`, e);
            }
        });

        // 5. Loro CRDT Update -> Broadcast to Network
        this.events.on('loro:local-update', (update: Uint8Array) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            
            this.providerManager.broadcast(update);
        });

        // 8. Sync Complete
        this.registerInternalEvent('loro:sync-session-complete', async () => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            this.broadcastManifest();
            this.scheduleConflictResolution();
        });

        /**
         * Action listener for note snapshot reset.
         * Received when a peer determines content is identical but frontiers differ.
         * The receiver only applies the reset if their local hash still matches
         * the resetHash, ensuring no local edits are lost.
         */
        this.events.on('note:reset-received', async (
            nodeId: string, resetHash: string, snapshot: Uint8Array
        ) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;

            try {
                const currentMeta = await this.noteBlob.getNoteMeta(nodeId);
                if (this.isDestroyed) return;

                // Hash guard: reject if doc changed since the manifest that triggered this reset
                if (!currentMeta || currentMeta.hash !== resetHash) {
                    logger.debug(`[SyncOrchestrator] Rejecting reset for ${nodeId}: local content changed since manifest`);
                    return;
                }

                logger.info(`[SyncOrchestrator] Adopting canonical frontier for note ${nodeId.substring(0, 8)}`);
                await this.noteBlob.replaceDoc(nodeId, snapshot);
                this.loro.requestReconcile();
            } catch (e) {
                logger.error(`[SyncOrchestrator] Failed to apply reset for note ${nodeId}`, e);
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

    private scheduleConflictResolution() {
        if (this.conflictTimer) clearTimeout(this.conflictTimer);
        this.conflictTimer = setTimeout(async () => {
            this.conflictTimer = null;
            if (this.isDestroyed) return;
            try {
                logger.info('[SyncOrchestrator] Triggering deferred conflict resolution pass...');
                await this.conflictResolver.resolveSemanticConflicts();
                // Materialize any renames/deletions that ConflictResolver made
                this.loro.requestReconcile();
            } catch (e) {
                logger.error('[SyncOrchestrator] Conflict resolution failed', e);
            }
        }, 5000); // 5s window for hashes to materialize in IndexedDB
    }
}
