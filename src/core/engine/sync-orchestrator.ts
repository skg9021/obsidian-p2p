import { App, Events, EventRef } from 'obsidian';
import { LoroDoc, decodeFrontiers, VersionVector } from 'loro-crdt';
import { LoroService } from './loro.service';
import { logger } from '../../utils/logger';
import { INetworkManager, IDocRepository, ISystemStateTracker, SystemState, IDestroyable, NoteLocalMeta, ITreeIndexService, SyncMessage } from '../interfaces';
import { ReconciliationState } from '../reconciler/reconciliation-state';
import { ConflictResolver } from './conflict-resolver';
import { GreedyBatcher } from '../../utils/greedy-batcher';

/**
 * The 'Glue' class that orchestrates synchronization events between
 * decoupled services (NoteBlob, ProviderManager, and LoroService).
 * 
 * Implements the "Pure Structural Root + Manifest Handshake" architecture.
 */
export class SyncOrchestrator implements IDestroyable {
    private isDestroyed = false;
    private eventRefs: EventRef[] = [];
    private internalHandlers: Map<string, (...args: any[]) => void> = new Map();

    constructor(
        private app: App,
        private events: Events,
        private loro: LoroService,
        private noteBlob: IDocRepository,
        private networkManager: INetworkManager,
        private stateTracker: ISystemStateTracker,
        private reconciler: { isStable: boolean, onStabilityChange(cb: () => void): void, forceApply(nodeId: string): void },
        private conflictResolver: ConflictResolver,
        private state: ReconciliationState,
        private treeIndex: ITreeIndexService
    ) {
        this.batcher = new GreedyBatcher(
            (batch) => this.networkManager.broadcast({ type: 'n-push', payload: { batches: batch } }),
            50 // 50ms batch window for real-time responsiveness
        );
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

    /** Batches local note updates for efficient network transport. */
    private batcher: GreedyBatcher<{nodeId: string, update: Uint8Array}>;

    /** 
     * Buffer for incoming remote updates to the note currently being edited.
     * Prevents UI jitter and cursor jumps.
     */
    private activeNoteBuffer: Map<string, Uint8Array[]> = new Map();
    private activeNoteIdleTimer: any = null;
    private activeNoteHeartbeatTimer: any = null;

    /**
     * Buffer for updates that arrive before the note exists in the structural root.
     */
    private ghostBuffer: Map<string, { updates: Uint8Array[], timestamp: number }> = new Map();

    /** Cache of the last sent local presence to prevent broadcast storms. */
    private lastSentPresence: string | null = null;
    private ephemeralUnsub: (() => void) | null = null;

    /** Aggregated list of discovered peers and their metadata. */
    private peers: Map<string, any> = new Map(); // LoroPeerId -> PeerInfo
    /** Mapping of transport-layer IDs to Loro Peer IDs for leave-event cleanup. */
    private transportToLoro: Map<string, string> = new Map();
    /** Set of adapter IDs that currently see a specific Loro Peer. */
    private peerAdapters: Map<string, Set<string>> = new Map();

    private fileTransfer: any = null;

    public setFileTransfer(service: any) {
        this.fileTransfer = service;
    }

    public initialize() {
        this.setupEventListeners();
        this.setupNetworkListeners();
        this.setupPresenceBroadcaster();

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
        
        this.startHealingLoop();
        this.startWatchdog();
    }

    /**
     * Initializes network event listeners by hooking into the NetworkManager.
     * This method implements the demultiplexing logic for the unified 'sync' channel.
     * It routes incoming SyncMessages to their respective handlers based on their type.
     */
    private setupNetworkListeners() {
        this.networkManager.onPeerJoin((peerId, adapterId) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            logger.info(`[SyncOrchestrator] Peer ${peerId} joined via ${adapterId} -> Triggering manifest broadcast`);
            this.broadcastManifest();
            this.broadcastLocalPresence();
        });

        this.networkManager.onPeerLeave((peerId, adapterId) => {
            if (this.isDestroyed) return;
            const loroId = this.transportToLoro.get(peerId);
            if (loroId) {
                const adapters = this.peerAdapters.get(loroId);
                if (adapters) {
                    adapters.delete(adapterId);
                    if (adapters.size === 0) {
                        this.peers.delete(loroId);
                        this.peerAdapters.delete(loroId);
                        this.transportToLoro.delete(peerId);
                        logger.info(`[SyncOrchestrator] Peer ${loroId} completely disconnected`);
                    }
                }
                this.loro.refreshPeerList(this.getPeers());
            }
        });

        this.networkManager.onMessage((msg: SyncMessage, peerId: string, adapterId: string) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;

            switch (msg.type) {
                case 'n-manifest':
                    this.handleManifest(msg.payload, peerId, adapterId);
                    break;
                
                case 'update':
                    this.loro.importUpdate(msg.payload);
                    break;
                
                case 'loro-snap':
                    this.loro.importSnapshot(msg.payload);
                    break;

                case 'n-push':
                    logger.debug(`[SyncOrchestrator] Processing n-push batch of ${msg.payload.batches.length} updates`);
                    msg.payload.batches.forEach(item => this.handleIncomingUpdate(item.nodeId, item.update));
                    this.events.trigger('note:push-received', msg.payload.batches);
                    break;

                case 'n-req':
                    this.handleSnapshotRequest(msg.payload, peerId, adapterId);
                    this.events.trigger('note:snapshot-requested', msg.payload, peerId, adapterId);
                    break;

                case 'n-snap':
                    this.handleSnapshotReceived(msg.payload.nodeId, msg.payload.snapshot, peerId);
                    this.events.trigger('note:snapshot-received', msg.payload.nodeId, msg.payload.snapshot, peerId);
                    break;

                case 'n-vv-req':
                    this.handleVVRequest(msg.payload.nodeId, msg.payload.vv, peerId, adapterId);
                    this.events.trigger('note:vv-req-received', msg.payload.nodeId, msg.payload.vv, peerId, adapterId);
                    break;

                case 'n-vv-res':
                    this.handleVVResponse(msg.payload.nodeId, msg.payload.update, peerId);
                    this.events.trigger('note:vv-res-received', msg.payload.nodeId, msg.payload.update, peerId);
                    break;

                case 'n-reset':
                    this.handleResetReceived(msg.payload.nodeId, msg.payload.resetHash, msg.payload.snapshot, peerId);
                    this.events.trigger('note:reset-received', msg.payload.nodeId, msg.payload.resetHash, msg.payload.snapshot, peerId);
                    break;

                case 'presence':
                case 'cursor':
                case 'awareness':
                    this.handlePresence(msg.payload, peerId, adapterId);
                    break;

                case 'f-probe':
                    this.events.trigger('file:probe-received', msg.payload, peerId, adapterId);
                    break;

                case 'f-probe-res':
                    this.events.trigger('file:probe-response-received', msg.payload.hash, msg.payload.loroId, peerId, adapterId);
                    break;

                default:
                    logger.debug(`[SyncOrchestrator] Unhandled SyncMessage type: ${msg.type}`);
            }
        });
    }

    /**
     * Handles incoming presence/cursor/awareness data from a remote peer.
     * Updates the local ephemeral store and the internal peer registry.
     */
    private handlePresence(data: any, transportPeerId: string, adapterId: string) {
        if (this.isDestroyed) return;

        const loroId = data.id || transportPeerId;
        this.transportToLoro.set(transportPeerId, loroId);
        
        let adapters = this.peerAdapters.get(loroId);
        if (!adapters) {
            adapters = new Set();
            this.peerAdapters.set(loroId, adapters);
        }
        adapters.add(adapterId);
        
        // Update Ephemeral Store for real-time UI (cursors, etc)
        // We merge with existing state to allow partial updates (cursor/awareness)
        if (this.loro.ephemeral) {
            const current = (this.loro.ephemeral.get(loroId) as Record<string, any>) || {};
            this.loro.ephemeral.set(loroId, { ...current, ...data });
        }

        // Update internal PeerInfo registry
        const currentPeer = this.peers.get(loroId) || {};
        const peerInfo = {
            id: loroId,
            peerId: transportPeerId,
            name: data.name || currentPeer.name || 'Unknown Peer',
            ip: data.ip || currentPeer.ip,
            isHost: data.isHost !== undefined ? data.isHost : currentPeer.isHost,
            port: data.port || currentPeer.port,
            source: this.getSourceFromAdapters(adapters),
            lastSeen: Date.now(),
            color: data.color || currentPeer.color
        };

        this.peers.set(loroId, peerInfo);
        
        // Trigger UI refresh via LoroService
        this.loro.refreshPeerList(this.getPeers());
    }

    private getSourceFromAdapters(adapterIds: Set<string>): any {
        const hasLocal = Array.from(adapterIds).some(id => id.includes('local'));
        const hasMqtt = Array.from(adapterIds).some(id => id.includes('mqtt'));

        if (hasLocal && hasMqtt) return 'both';
        if (hasLocal) return 'local';
        if (hasMqtt) return 'internet';
        return 'unknown';
    }

    /**
     * Returns the aggregated list of all known peers.
     */
    public getPeers(): any[] {
        return Array.from(this.peers.values());
    }

    /**
     * Returns a specific peer's metadata and the first adapter it was seen on.
     * Used by services that need to send targeted messages (e.g. FileTransfer, ConfigSharing).
     */
    /**
     * Resolves a transport-layer peer ID (e.g. from Trystero) to a Loro Peer ID.
     */
    public getLoroId(transportId: string): string | undefined {
        return this.transportToLoro.get(transportId);
    }

    public getPeerProvider(loroId: string): { adapterId: string; peer: any } | null {
        const peer = this.peers.get(loroId);
        const adapters = this.peerAdapters.get(loroId);
        if (peer && adapters && adapters.size > 0) {
            // Pick first available adapter for this peer
            const adapterId = Array.from(adapters)[0];
            return { adapterId, peer };
        }
        return null;
    }

    /**
     * Sets up presence tracking (cursors/selection) using Loro's EphemeralStore.
     * Local changes are broadcast to all connected peers via the multiplexed 'presence' channel.
     */
    private setupPresenceBroadcaster() {
        if (!this.loro.ephemeral) return;

        this.ephemeralUnsub = this.loro.ephemeral.subscribe(() => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            const myId = this.loro.peerIdStr;
            const myPresence = this.loro.ephemeral.get(myId) as Record<string, any>;
            if (myPresence) {
                // Deduplicate broadcasts to prevent presence ping-pong loops
                const presenceStr = JSON.stringify(myPresence);
                if (presenceStr === this.lastSentPresence) return;

                const lastPresence = this.lastSentPresence ? JSON.parse(this.lastSentPresence) : {};
                const onlyCursorChanged = this.didOnlyCursorChange(lastPresence, myPresence);

                if (onlyCursorChanged) {
                    this.networkManager.broadcast({
                        type: 'cursor',
                        payload: {
                            id: myId,
                            selection: myPresence.cursor,
                            activeFile: myPresence.currentFile
                        }
                    });
                } else {
                    this.networkManager.broadcast({
                        type: 'presence',
                        payload: {
                            id: myId,
                            ...myPresence
                        } as any
                    });
                }
                
                this.lastSentPresence = presenceStr;
            }
        });

        // Initial broadcast
        this.broadcastLocalPresence();
    }

    /**
     * Broadcasts the local peer's presence to all connected peers.
     */
    private broadcastLocalPresence() {
        if (!this.loro.ephemeral) return;
        const myId = this.loro.peerIdStr;
        const myPresence = this.loro.ephemeral.get(myId) as Record<string, any>;
        if (myPresence) {
            this.lastSentPresence = JSON.stringify(myPresence);
            this.networkManager.broadcast({
                type: 'presence',
                payload: {
                    id: myId,
                    ...myPresence
                } as any
            });
        }
    }

    /**
     * Heuristic to determine if only the cursor or current file changed between two presence states.
     * Used to optimize network traffic by sending targeted 'cursor' messages instead of full presence.
     */
    private didOnlyCursorChange(prev: any, next: any): boolean {
        const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
        keys.delete('id'); // ID is metadata and often added/removed
        
        let cursorChanged = false;
        let fileChanged = false;
        let otherChanged = false;

        for (const key of keys) {
            if (key === 'cursor') {
                if (JSON.stringify(prev[key]) !== JSON.stringify(next[key])) cursorChanged = true;
            } else if (key === 'currentFile') {
                if (prev[key] !== next[key]) fileChanged = true;
            } else {
                // If any other key changed, we need a full presence broadcast
                if (JSON.stringify(prev[key]) !== JSON.stringify(next[key])) otherChanged = true;
            }
        }

        // Return true only if something cursor-related changed and nothing else did
        return (cursorChanged || fileChanged) && !otherChanged;
    }

    /**
     * Broadcasts a discovery probe for a specific content hash.
     * Used by FileTransferService to locate peers holding a specific binary asset.
     */
    public broadcastProbe(hash: string) {
        if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
        this.networkManager.broadcast({ type: 'f-probe', payload: hash });
    }

    /**
     * Replies to a discovery probe, indicating ownership of a content hash.
     */
    public replyToProbe(hash: string, targetPeerId: string, adapterId?: string) {
        if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
        this.networkManager.send({
            type: 'f-probe-res',
            payload: { hash, loroId: this.loro.peerIdStr }
        }, targetPeerId, adapterId);
    }

    /**
     * Handles an incoming note manifest from a remote peer.
     * 
     * The manifest contains a mapping of NodeIDs to their latest local metadata (frontiers, hashes).
     * This method performs a 4-case diffing logic:
     * 1. Missing Locally: Request full snapshot.
     * 2. Frontiers Match: Already in sync, ignore.
     * 3. Hash Match, Frontiers Differ: Perform Frontier Reset (Adopt remote state).
     * 4. Both Differ: Initiate Stage 2 VersionVector handshake to pull deltas.
     * 
     * @param manifest Map of NodeID to NoteLocalMeta from the remote peer.
     * @param peerId The sender's unique peer identifier.
     * @param adapterId The identifier of the adapter the message was received through.
     */
    private async handleManifest(manifest: Record<string, NoteLocalMeta>, peerId: string, adapterId: string) {
        // --- PHASED SYNC GATE ---
        // If the reconciler is busy with structural changes, wait for it to stabilize
        // before we start pulling blobs for potentially duplicate nodes.
        if (!this.reconciler.isStable) {
            logger.debug('[SyncOrchestrator] Deferring manifest processing: Reconciler is unstable');
            this.reconciler.onStabilityChange(() => {
                this.handleManifest(manifest, peerId, adapterId);
            });
            return;
        }

        logger.debug(`[SyncOrchestrator] Received note manifest from ${peerId} via ${adapterId} (${Object.keys(manifest).length} entries)`);

        for (const [nodeId, remoteMeta] of Object.entries(manifest)) {
            await this.processManifestEntry(nodeId, remoteMeta, peerId, adapterId);
        }

        // Process ghost buffer for nodes that might have just materialized
        this.processGhostBuffer();

        // Proactively trigger file reconciliation to avoid waiting for the 1.5s debounce
        // if we just received a manifest that might contain binary assets.
        if (this.fileTransfer) {
            // Register the manifest sender as a provider for binary hashes they advertise.
            // Without this, processQueue() would find no providers and the download would never start.
            const senderLoroId = this.getLoroId(peerId) || peerId;
            for (const [nodeId, remoteMeta] of Object.entries(manifest)) {
                if (remoteMeta.hash) {
                    this.fileTransfer.registerProvider(remoteMeta.hash, senderLoroId);
                }
            }

            logger.info('[SyncOrchestrator] Manifest processing complete -> triggering proactive file reconciliation');
            this.fileTransfer.forceReconcile();
        }
    }

    public destroy(): void {
        this.isDestroyed = true;
        if (this.conflictTimer) clearTimeout(this.conflictTimer);
        if (this.watchdogInterval) clearInterval(this.watchdogInterval);
        if (this.healingInterval) clearInterval(this.healingInterval);
        if (this.activeNoteIdleTimer) clearTimeout(this.activeNoteIdleTimer);
        if (this.activeNoteHeartbeatTimer) clearTimeout(this.activeNoteHeartbeatTimer);
        
        if (this.ephemeralUnsub) {
            this.ephemeralUnsub();
            this.ephemeralUnsub = null;
        }

        this.batcher.dispose();
        this.eventRefs.forEach(ref => this.app.workspace.offref(ref));
        this.eventRefs = [];
        
        // Clean up internal event bus listeners
        for (const [name, handler] of this.internalHandlers) {
            this.events.off(name, handler);
        }
        this.internalHandlers.clear();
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

    /**
     * Registers a listener on the internal Obsidian event bus and tracks it for cleanup.
     */
    private registerInternalEvent(name: string, handler: (...args: any[]) => void) {
        this.internalHandlers.set(name, handler);
        this.events.on(name, handler);
    }

    private setupEventListeners() {
        // --- Note Data Exchange (Stage 2 & 3) ---

        // 5. Direct Note Update (Stage 3 Push - Legacy/Alternative path)
        this.registerInternalEvent('note:remote-update', async (nodeId: string, update: Uint8Array) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            this.handleIncomingUpdate(nodeId, update);
        });

        // --- Core Engine Handlers ---

        // 1. Local Updates (from NodeBlob) -> Greedy Batcher
        this.registerInternalEvent('note:local-update', (nodeId: string, update: Uint8Array) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            this.batcher.push({ nodeId, update });

            // If we are currently buffering remote updates for this note,
            // reset the idle timer because the user just typed.
            const activeNodeId = this.getActiveNodeId();
            if (nodeId === activeNodeId && this.activeNoteIdleTimer) {
                clearTimeout(this.activeNoteIdleTimer);
                this.activeNoteIdleTimer = setTimeout(() => this.flushActiveNoteBuffer(nodeId), 500);
            }
        });

        // 7. Loro CRDT Update -> Broadcast to Network (Root Doc)
        this.registerInternalEvent('loro:local-update', (update: Uint8Array) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            this.networkManager.broadcast({ type: 'update', payload: update });
        });

        // 7. Sync Complete (Root Doc)
        this.registerInternalEvent('loro:sync-session-complete', async () => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            logger.debug('[SyncOrchestrator] Loro sync session complete -> Triggering manifest broadcast & cleanup');
            this.broadcastManifest();
            this.scheduleConflictResolution();
            this.processGhostBuffer();
        });

        // 8. Binary Updated (Local) -> Broadcast Manifest
        this.registerInternalEvent('note:binary-updated', (nodeId: string, hash: string) => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            logger.info(`[SyncOrchestrator] Binary updated for ${nodeId.substring(0, 8)} (${hash.substring(0, 8)}) -> Tracking hash and triggering manifest broadcast`);
            
            // CRITICAL: We must track this hash->nodeId mapping locally so we can serve f-probe/f-req requests
            this.state.trackHash(hash, nodeId);
            
            this.broadcastManifest();
        });
    }

    private async handleSnapshotRequest(nodeId: string, peerId: string, adapterId?: string) {
        if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
        logger.info(`[SyncOrchestrator] Peer ${peerId} requested snapshot for note ${nodeId.substring(0, 8)} via ${adapterId}`);
        try {
            const doc = await this.noteBlob.getDoc(nodeId);
            if (!doc) {
                logger.warn(`[SyncOrchestrator] Could not find doc for snapshot request: ${nodeId}`);
                return;
            }
            const snapshot = doc.export({ mode: 'snapshot' });
            this.networkManager.send({
                type: 'n-snap',
                payload: { nodeId, snapshot }
            }, peerId, adapterId);
        } catch (e) {
            logger.error(`[SyncOrchestrator] Failed to fulfill snapshot request for ${nodeId}`, e);
        }
    }

    private async handleSnapshotReceived(nodeId: string, snapshot: Uint8Array, peerId: string) {
        if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
        logger.info(`[SyncOrchestrator] Received snapshot for note ${nodeId.substring(0, 8)} from ${peerId}`);
        try {
            await this.noteBlob.importRemoteUpdate(nodeId, snapshot);
            this.pendingNoteSyncs.delete(nodeId);
            this.loro.requestReconcile();
        } catch (e) {
            logger.error(`[SyncOrchestrator] Failed to apply snapshot for ${nodeId}`, e);
        }
    }

    private async handleVVRequest(nodeId: string, vv: Uint8Array, peerId: string, adapterId?: string) {
        if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
        logger.debug(`[SyncOrchestrator] Peer ${peerId} requested VV delta for note ${nodeId.substring(0, 8)} via ${adapterId}`);
        try {
            const doc = await this.noteBlob.getDoc(nodeId);
            const remoteVV = VersionVector.decode(vv);
            const actualDelta = doc.export({ mode: 'update', from: remoteVV });
            
            if (actualDelta.byteLength > 0) {
                this.networkManager.send({
                    type: 'n-vv-res',
                    payload: { nodeId, update: actualDelta }
                }, peerId, adapterId);
            }
        } catch (e) {
            logger.error(`[SyncOrchestrator] Failed to fulfill VV request for ${nodeId}`, e);
        }
    }

    private async handleVVResponse(nodeId: string, update: Uint8Array, peerId: string) {
        if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
        logger.info(`[SyncOrchestrator] Received VV delta for ${nodeId.substring(0, 8)} (${update.byteLength} bytes)`);
        try {
            await this.noteBlob.importRemoteUpdate(nodeId, update);
            this.pendingNoteSyncs.delete(nodeId);
            this.loro.requestReconcile();
        } catch (e) {
            logger.error(`[SyncOrchestrator] Failed to apply VV response for ${nodeId}`, e);
        }
    }

    private async handleResetReceived(nodeId: string, resetHash: string, snapshot: Uint8Array, peerId: string) {
        if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;

        try {
            const currentMeta = await this.noteBlob.getNoteMeta(nodeId);
            if (this.isDestroyed) return;

            // Hash guard: reject if doc changed since the manifest that triggered this reset
            if (!currentMeta || currentMeta.hash !== resetHash) {
                logger.debug(`[SyncOrchestrator] Rejecting reset for ${nodeId}: local content changed since manifest`);
                return;
            }

            logger.info(`[SyncOrchestrator] Adopting canonical frontier for note ${nodeId.substring(0, 8)} from ${peerId}`);
            await this.noteBlob.replaceDoc(nodeId, snapshot);
            this.loro.requestReconcile();
        } catch (e) {
            logger.error(`[SyncOrchestrator] Failed to apply reset for note ${nodeId}`, e);
        }
    }

    private frontiersEqual(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
        if (!a || !b) return a === b;
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) return false;
        }
        return true;
    }

    private async handleDivergence(nodeId: string, localMeta: NoteLocalMeta, remote: any, peerId: string, adapterId?: string) {
        await this.processManifestEntry(nodeId, remote, peerId, adapterId);
    }

    private async processManifestEntry(nodeId: string, remoteMeta: NoteLocalMeta, peerId: string, adapterId?: string) {
        if (this.isDestroyed) return;
        try {
            const localMeta = await this.noteBlob.getNoteMeta(nodeId);
            if (this.isDestroyed) return;

            // Case 1: We don't have this note at all → request full snapshot
            if (!localMeta) {
                if (this.pendingNoteSyncs.has(nodeId)) return;
                logger.info(`[SyncOrchestrator] Note ${nodeId.substring(0, 8)} missing locally. Requesting snapshot from ${peerId} via ${adapterId}`);
                this.pendingNoteSyncs.set(nodeId, { peerId, timestamp: Date.now(), stage: 'snapshot', isActive: nodeId === this.getActiveNodeId() });
                this.networkManager.send({ type: 'n-req', payload: nodeId }, peerId, adapterId);
                return;
            }

            // Case 2: Frontiers match → fully in sync, skip
            if (this.frontiersEqual(localMeta.frontiers, remoteMeta.frontiers)) {
                return;
            }

            // Case 3: Hash matches but frontiers differ → Adopt Frontiers (Snapshot Reset)
            // This happens when content is converged but history is divergent or messy.
            if (localMeta.hash === remoteMeta.hash) {
                // Deterministic leader: lower peer_id string sends the canonical reset
                const localPeerId = this.loro.peerIdStr;
                if (localPeerId < peerId) {
                    logger.info(`[SyncOrchestrator] Note ${nodeId}: hash match, sending canonical reset to ${peerId} via ${adapterId}`);
                    const doc = await this.noteBlob.getDoc(nodeId);
                    const snapshot = doc.export({ mode: 'snapshot' });
                    this.networkManager.send({
                        type: 'n-reset',
                        payload: { nodeId, resetHash: localMeta.hash, snapshot }
                    }, peerId, adapterId);
                } else {
                    logger.debug(`[SyncOrchestrator] Note ${nodeId}: hash match, waiting for reset from ${peerId}`);
                }
                return;
            }

            // Case 4: Both differ → Initiate Stage 2 (VV Handshake or immediate Delta)
            if (this.pendingNoteSyncs.has(nodeId)) return;

            // O(1) PERFORMANCE OPTIMIZATION: Compare VersionVectors without deserializing history.
            // Since NoteLocalMeta contains the cached VersionVector, we can detect if we are
            // ahead and push the delta immediately.
            const remoteVV = VersionVector.decode(remoteMeta.versionVector);
            const localVV = VersionVector.decode(localMeta.versionVector);

            const cmp = localVV.compare(remoteVV);

            if (cmp === 1) {
                logger.info(`[SyncOrchestrator] Note ${nodeId.substring(0, 8)}: we are ahead. Pushing delta to ${peerId} via ${adapterId}`);
                const doc = await this.noteBlob.getDoc(nodeId);
                const delta = doc.export({ mode: 'update', from: remoteVV });
                if (delta.byteLength > 0) {
                    this.networkManager.send({
                        type: 'n-vv-res',
                        payload: { nodeId, update: delta }
                    }, peerId, adapterId);
                }
                return;
            }

            logger.info(`[SyncOrchestrator] Note ${nodeId.substring(0, 8)}: diverged, behind, or concurrent. Requesting VV delta from ${peerId} via ${adapterId}`);
            this.pendingNoteSyncs.set(nodeId, { peerId, timestamp: Date.now(), stage: 'vv', isActive: nodeId === this.getActiveNodeId() });

            this.networkManager.send({
                type: 'n-vv-req',
                payload: { nodeId, vv: localMeta.versionVector }
            }, peerId, adapterId);

        } catch (e) {
            logger.error(`[SyncOrchestrator] Manifest diff failed for note ${nodeId}`, e);
        }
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
            this.networkManager.broadcast({ type: 'n-manifest', payload: manifest });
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
                logger.debug('[SyncOrchestrator] Triggering deferred conflict resolution pass...');
                const modified = await this.conflictResolver.resolveSemanticConflicts();
                
                // ONLY trigger reconciliation if structural mutations actually occurred.
                // This breaks the infinite sync loop (issue #19).
                if (modified) {
                    logger.info('[SyncOrchestrator] Conflicts resolved -> Triggering reconciliation');
                    this.loro.requestReconcile();
                }
            } catch (e) {
                logger.error('[SyncOrchestrator] Conflict resolution failed', e);
            }
        }, 5000); // 5s window for hashes to materialize in IndexedDB
    }

    private handleIncomingUpdate(nodeId: string, update: Uint8Array) {
        // Ghost Buffer: If note doesn't exist in structural doc yet, buffer it
        if (!this.loro.isNodeMaterialized(nodeId)) {
            logger.debug(`[SyncOrchestrator] Node ${nodeId.substring(0, 8)} unknown. Ghost buffering update.`);
            const ghost = this.ghostBuffer.get(nodeId) || { updates: [], timestamp: Date.now() };
            ghost.updates.push(update);
            this.ghostBuffer.set(nodeId, ghost);
            
            // Prune old ghosts periodically
            if (this.ghostBuffer.size > 100) {
                const now = Date.now();
                for (const [id, g] of this.ghostBuffer.entries()) {
                    if (now - g.timestamp > 5000) this.ghostBuffer.delete(id);
                }
            }
            return;
        }

        const activeNodeId = this.getActiveNodeId();
        if (nodeId === activeNodeId) {
            // Active Note Guard: Buffer if user is typing
            logger.debug(`[SyncOrchestrator] Buffering update for ACTIVE note ${nodeId.substring(0, 8)}`);
            const updates = this.activeNoteBuffer.get(nodeId) || [];
            updates.push(update);
            this.activeNoteBuffer.set(nodeId, updates);

            // Restart idle timer
            if (this.activeNoteIdleTimer) clearTimeout(this.activeNoteIdleTimer);
            this.activeNoteIdleTimer = setTimeout(() => this.flushActiveNoteBuffer(nodeId), 500);

            // Ensure hard heartbeat
            if (!this.activeNoteHeartbeatTimer) {
                this.activeNoteHeartbeatTimer = setTimeout(() => this.flushActiveNoteBuffer(nodeId), 2000);
            }
        } else {
            // Background note: apply immediately
            this.applyUpdate(nodeId, update);
        }
    }

    private flushActiveNoteBuffer(nodeId: string) {
        if (this.activeNoteIdleTimer) clearTimeout(this.activeNoteIdleTimer);
        if (this.activeNoteHeartbeatTimer) clearTimeout(this.activeNoteHeartbeatTimer);
        this.activeNoteIdleTimer = null;
        this.activeNoteHeartbeatTimer = null;

        const updates = this.activeNoteBuffer.get(nodeId);
        if (updates && updates.length > 0) {
            logger.info(`[SyncOrchestrator] Flushing ${updates.length} buffered updates to ACTIVE note ${nodeId.substring(0, 8)}`);
            updates.forEach(upd => this.applyUpdate(nodeId, upd));
            this.activeNoteBuffer.delete(nodeId);
        }
    }

    private async applyUpdate(nodeId: string, update: Uint8Array) {
        try {
            await this.noteBlob.importRemoteUpdate(nodeId, update);
            this.loro.requestReconcile();
        } catch (e) {
            logger.error(`[SyncOrchestrator] Failed to apply update for ${nodeId}`, e);
        }
    }

    private processGhostBuffer() {
        if (this.ghostBuffer.size === 0) return;
        const now = Date.now();
        
        for (const [nodeId, ghost] of this.ghostBuffer.entries()) {
            if (this.loro.isNodeMaterialized(nodeId)) {
                logger.info(`[SyncOrchestrator] Ghost node ${nodeId.substring(0, 8)} now materialized. Applying ${ghost.updates.length} updates.`);
                ghost.updates.forEach(upd => this.applyUpdate(nodeId, upd));
                this.ghostBuffer.delete(nodeId);
            } else if (now - ghost.timestamp > 5000) {
                logger.debug(`[SyncOrchestrator] Pruning stale ghost node: ${nodeId}`);
                this.ghostBuffer.delete(nodeId);
            }
        }
    }

    private startHealingLoop() {
        this.healingInterval = setInterval(() => {
            if (this.isDestroyed || this.stateTracker.getState() < SystemState.READY) return;
            logger.debug('[SyncOrchestrator] Periodic background healing: Broadcasting manifest');
            this.broadcastManifest();
        }, 60000); // 60s background healing loop
    }
}
