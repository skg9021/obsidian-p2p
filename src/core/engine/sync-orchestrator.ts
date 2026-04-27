import { App, Events } from 'obsidian';
import { decodeFrontiers, LoroDoc } from 'loro-crdt';
import { LoroService } from './loro.service';
import { logger } from './logger.service';
import { IProviderManager, INoteBlobService, ISystemStateTracker, SystemState } from '../interfaces';
import { ReconciliationState } from '../reconciler/reconciliation-state';

/**
 * The 'Glue' class that orchestrates synchronization events between
 * decoupled services (NoteBlob, ProviderManager, and LoroService).
 */
export class SyncOrchestrator {
    private isDestroyed = false;

    constructor(
        private app: App,
        private events: Events,
        private loro: LoroService,
        private noteBlob: INoteBlobService,
        private providerManager: IProviderManager,
        private stateTracker: ISystemStateTracker,
        private reconciler: { isStable: boolean, onStabilityChange(cb: () => void): void },
        private conflictResolver: any, // Will be ConflictResolver
        private state: ReconciliationState
    ) {
        // Lightweight constructor
    }

    public initialize() {
        this.setupEventListeners();
        
        // 0. PRIORITY LANE: Broadcast manifest when active note changes
        // This ensures peers immediately see our interest in the new active note.
        this.app.workspace.on('active-leaf-change', () => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            logger.info('[SyncOrchestrator] Active leaf changed -> Triggering priority manifest broadcast');
            this.broadcastManifest();
        });
    }

    public destroy() {
        this.isDestroyed = true;
        if (this.conflictTimer) clearTimeout(this.conflictTimer);
    }

    private setupEventListeners() {
        // 1. Local Note Update -> Broadcast to Network
        this.events.on('note:local-update', (nodeId: string, update: Uint8Array) => {
            if (this.isDestroyed || this.loro.isRemoteUpdate || this.stateTracker.getState() < SystemState.READY) return;
            
            logger.debug(`[SyncOrchestrator] Note Local Update: ${nodeId}`);
            this.providerManager.broadcastNoteUpdate(nodeId, update);
        });

        // 2. Remote Note Update -> Import into Local CRDT
        this.events.on('note:remote-update', async (nodeId: string, update: Uint8Array) => {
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
            
            // 1. PRIORITY SYNC: Process active note first
            const activeNodeId = this.getActiveNodeId();
            if (activeNodeId && manifest.has(activeNodeId)) {
                logger.info(`[SyncOrchestrator] PRIORITY sync for active note: ${activeNodeId.substring(0, 8)}`);
                await this.processManifestEntry(activeNodeId, manifest.get(activeNodeId)!, peerId, strategyId);
            }

            // 2. BACKGROUND SYNC: Process remaining notes
            for (const [nodeId, remoteMeta] of manifest) {
                if (this.isDestroyed) return;

                // Track remote hash in global state to enable deduplication in ConflictResolver
                this.state.trackHash(remoteMeta.hash, nodeId);

                if (nodeId === activeNodeId) continue; // Skip as it was handled in priority lane
                
                await this.processManifestEntry(nodeId, remoteMeta, peerId, strategyId);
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

        // After a root doc sync completes:
        // 1. Broadcast our note manifest to peers.
        // 2. Schedule a high-fidelity conflict resolution pass (deferred 5s).
        this.events.on('loro:sync-session-complete', async () => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            
            // Step 1: Manifest Exchange
            this.broadcastManifest();

            // Step 2: Post-Sync Reconciliation (GIVES TIME FOR HASHES TO ARRIVE)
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

    /**
     * Builds and broadcasts the current note manifest to all peers.
     */
    private async broadcastManifest() {
        try {
            const manifest = await this.noteBlob.buildManifest();
            if (this.isDestroyed) return;
            
            const wireManifest = new Map<string, { hash: string, frontiers: Uint8Array }>();
            for (const [nodeId, meta] of manifest) {
                wireManifest.set(nodeId, { hash: meta.hash, frontiers: meta.frontiers });
            }
            this.providerManager.broadcastNoteManifest(wireManifest);
        } catch (e) {
            logger.error('[SyncOrchestrator] Failed to broadcast manifest', e);
        }
    }

    /**
     * Processes a single manifest entry and decides whether to skip, 
     * export a delta, or request a snapshot.
     */
    private async processManifestEntry(
        nodeId: string, 
        remoteMeta: { hash: string, frontiers: Uint8Array }, 
        peerId: string, 
        strategyId: string
    ) {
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
                return;
            }

            // Case 2: Frontiers match → fully in sync, skip
            if (this.frontiersEqual(localMeta.frontiers, remoteMeta.frontiers)) {
                return;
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
                return;
            }

            // Case 4: Both differ → try delta sync, fallback to snapshot request
            try {
                logger.debug(`[SyncOrchestrator] Note ${nodeId.substring(0, 8)}: diverged. Exporting delta for ${peerId}`);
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
                logger.warn(`[SyncOrchestrator] Delta computation failed for note ${nodeId.substring(0, 8)} (extreme divergence). Requesting full snapshot from ${peerId}.`);
                const strategy = this.providerManager.getStrategy(strategyId as any);
                if (strategy?.provider && typeof strategy.provider.sendNoteRequest === 'function') {
                    strategy.provider.sendNoteRequest(nodeId, peerId);
                }
            }
        } catch (e) {
            logger.error(`[SyncOrchestrator] Manifest diff failed for note ${nodeId}`, e);
        }
    }

    /**
     * Gets the NodeID of the note currently open in the Obsidian workspace.
     */
    private getActiveNodeId(): string | undefined {
        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile) return undefined;
        return this.state.getIdByPath(activeFile.path);
    }

    /**
     * Compares two encoded frontier byte arrays for equality.
     * @returns true if the frontiers represent the same CRDT state.
     */
    private frontiersEqual(a: Uint8Array, b: Uint8Array): boolean {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) return false;
        }
        return true;
    }

    private conflictTimer: any = null;
    /**
     * Schedules a semantic conflict resolution pass.
     * Use a trailing debounce/timer to wait for all note-sync deltas and binary discovery
     * to settle, ensuring the resolver has access to all hashes for accurate deduplication.
     */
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
