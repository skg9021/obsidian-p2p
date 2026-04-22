import { LoroDoc, EphemeralStore, LoroEventBatch, encodeFrontiers, decodeFrontiers } from 'loro-crdt';
import { logger } from '../logger.service';
import { PeerInfo, ConnectionStatus, NoteUpdatePayload, NoteResetPayload } from '../p2p-types';
import { DEV_CONFIG } from '../../dev-config';

/**
 * Configuration options for the LoroProvider.
 */
export interface LoroProviderOptions {
    /** Unique name for the Trystero room */
    roomName: string;
    /** Local peer's unique identifier (Loro peerIdStr) */
    clientId: string;
    /** The source type of the peer (e.g., 'p2p') */
    source: PeerInfo['source'];
    /** Whether to enable verbose debug logging */
    enableDebugLogs?: boolean;
    /** Frequency in ms to flush batched updates to the network */
    syncDeltaFrequency?: number;
}

/**
 * LoroProvider manages the synchronization of a Loro document over a Trystero P2P room.
 * It handles handshakes, incremental updates, snapshots, and ephemeral presence (cursors).
 * 
 * It uses a hybrid sync strategy:
 * 1. Handshake: Uses Frontiers/VersionVectors to exchange missing data on join.
 * 2. Optimized Live Stream: Throttles and batches outgoing local updates.
 * 3. Note Multiplexing: Allows syncing specific sub-documents (notes) on demand.
 */
export class LoroProvider {
    /** Whether the provider has been destroyed and should no longer process events. */
    private isDestroyed = false;
    /** Current P2P connection status. */
    private status: ConnectionStatus = 'disconnected';
    /** Registered callbacks for when the known peer list changes. */
    private onPeerUpdateCallbacks: Set<() => void> = new Set();
    /** Registered callbacks for when the connection status changes. */
    private onStatusChangedCallbacks: Set<(status: ConnectionStatus) => void> = new Set();
    /** Registered callbacks for when a full sync cycle completes. */
    private onSyncSessionCompleteCallbacks: Set<() => void> = new Set();
    
    /** Map of internal Trystero peer IDs to our abstract PeerInfo objects. */
    private peers: Map<string, PeerInfo> = new Map();

    /** Trystero action to send incremental Loro updates. */
    private sendUpdate: any;
    /** Trystero action to send full Loro document snapshots. */
    private sendSnapshot: any;
    /** Trystero action to send presence/cursor data. */
    private sendPresence: any;
    /** Trystero action to initiate a Loro handshake (Frontiers). */
    private sendHandshake: any;
    /** Trystero action to signal a sync failure requiring a full snapshot. */
    private sendPanic: any;
    /** Trystero action to broadcast a file discovery probe. */
    private sendProbe: any;
    /** Trystero action to respond to a file discovery probe. */
    private sendProbeRes: any;
    /** Trystero action to send sub-document (note) updates. */
    private sendNoteUpdate: any;
    /** Trystero action to request a full note snapshot when missing. */
    public sendNoteRequest: any;
    /** Trystero action to send a full note snapshot in response to a request. */
    public sendNoteSnapshot: any;
    /** Trystero action to send note manifest on peer join. */
    private sendNoteManifest: any;
    /** Trystero action to send a canonical snapshot reset for frontier convergence. */
    private sendNoteReset: any;
    /** Trystero action to request a VersionVector-based delta (fallback). */
    private sendVVReq: any;
    /** Trystero action to send a VersionVector-based delta (fallback response). */
    private sendVVRes: any;

    /** Tracks the latest known VersionVector of each peer to optimize outgoing updates. */
    private peerFrontiers: Map<string, Uint8Array> = new Map();
    /** VersionVector checkpoint from the last successful flush.
     *  Used to re-export a single merged delta covering all changes since. */
    private lastFlushedVV: any = null;
    /** Approximate bytes of pending local changes since last flush (for critical-flush threshold). */
    private pendingBytes: number = 0;
    /** Timer handle for the throttled update flush. */
    private throttleTimer: any = null;
    /** Debounce timer for triggering sync-complete after a burst of inbound root-doc updates. */
    private updateSyncTimer: any = null;

    /** Registered callback for multiplexed note updates. */
    private onNoteUpdateCallback: ((nodeId: string, update: Uint8Array) => void) | null = null;
    /** Callback for when a remote peer requests a missing note snapshot. */
    private onNoteRequestCallback: ((nodeId: string, peerId: string) => void) | null = null;
    /** Callback for when a remote manifest is received. */
    private onNoteManifestCallback: ((manifest: Map<string, { hash: string, frontiers: Uint8Array }>, peerId: string) => void) | null = null;
    /** Callback for when a remote note reset is received. */
    private onNoteResetCallback: ((nodeId: string, resetHash: string, snapshot: Uint8Array) => void) | null = null;

    /** Running statistics for network throughput logging. */
    private logStats = { updates: 0, bytes: 0 };
    /** Timestamp of the last processed throughput log. */
    private lastLogTime = Date.now();

    /** List of unsubscription functions to call during destruction. */
    private unsubs: (() => void)[] = [];
    /** Guard to ensure Trystero actions are only initialized once. */
    private actionsInitialized = false;

    /**
     * Creates an instance of LoroProvider.
     * @param doc The Loro document to synchronize.
     * @param room The Trystero room instance.
     * @param ephemeral The EphemeralStore for presence data.
     * @param options Configuration options.
     */
    constructor(
        public doc: LoroDoc,
        public room: any, // Trystero room
        public ephemeral: EphemeralStore,
        public options: LoroProviderOptions
    ) {
        this.setupActions();
        this.setupSync();
        this.setupPresence();
    }

    /**
     * Initializes Trystero actions and sets up listeners for remote messages.
     * This includes handling updates, snapshots, handshakes, and note-specific sync.
     */
    private setupActions() {
        if (this.actionsInitialized) return;
        this.actionsInitialized = true;

        // Initialize all actions once to prevent listener leaks and state issues
        const [sendUpdate, getUpdate] = this.room.makeAction('loro-upd');
        const [sendSnapshot, getSnapshot] = this.room.makeAction('loro-snap');
        const [sendHandshake, getHandshake] = this.room.makeAction('loro-sync-h');
        const [sendPanic, getPanic] = this.room.makeAction('loro-sync-p');
        const [sendProbe, getProbe] = this.room.makeAction('f-probe');
        const [sendProbeRes, getProbeRes] = this.room.makeAction('f-probe-res');
        const [sendPresence, getPresence] = this.room.makeAction('presence');
        const [sendNoteUpdate, getNoteUpdate] = this.room.makeAction('n-upd');
        const [sendNoteRequest, getNoteRequest] = this.room.makeAction('n-req');
        const [sendNoteSnapshot, getNoteSnapshot] = this.room.makeAction('n-snap');
        const [sendNoteManifest, getNoteManifest] = this.room.makeAction('n-manifest');
        const [sendNoteReset, getNoteReset] = this.room.makeAction('n-reset');
        const [sendVVReq, getVVReq] = this.room.makeAction('sync-vv-req');
        const [sendVVRes, getVVRes] = this.room.makeAction('sync-vv-res');

        this.sendUpdate = sendUpdate;
        this.sendSnapshot = sendSnapshot;
        this.sendHandshake = sendHandshake;
        this.sendPanic = sendPanic;
        this.sendProbe = sendProbe;
        this.sendProbeRes = sendProbeRes;
        this.sendPresence = sendPresence;
        this.sendNoteUpdate = sendNoteUpdate;
        this.sendNoteRequest = (nodeId: string, peerId: string) => {
            this.log(`Requesting snapshot for note ${nodeId.substring(0, 8)} from ${peerId}`);
            sendNoteRequest(nodeId, peerId);
        };
        this.sendNoteSnapshot = sendNoteSnapshot;
        this.sendNoteManifest = sendNoteManifest;
        this.sendNoteReset = sendNoteReset;
        this.sendVVReq = sendVVReq;
        this.sendVVRes = sendVVRes;

        /**
         * Action listener for incremental document updates.
         * Applies the received delta to the local Loro document.
         */
        getUpdate((data: any, peerId: string) => {
            if (this.isDestroyed) return;
            try {
                const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
                this.doc.import(bytes);
                this.throttledLog(bytes.byteLength);
                // Debounced: fires once after a burst of inbound updates settles.
                // Ensures note manifest exchange is triggered even without a handshake.
                this.debouncedNotifySyncComplete();
            } catch (err) {
                logger.error(`[LoroProvider] Import error from ${peerId}. Triggering PANIC.`, err);
                this.sendPanic({}, peerId);
            }
        });

        /**
         * Action listener for full document snapshots.
         * Used to recover from sync drift or catastrophic application errors.
         */
        getSnapshot((data: any, peerId: string) => {
            if (this.isDestroyed) return;
            try {
                const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
                this.doc.import(bytes);
                this.log(`Imported full snapshot from ${peerId} (${bytes.byteLength} bytes)`);
                this.notifySyncComplete();
            } catch (err) {
                logger.error(`[LoroProvider] Snapshot import failed from ${peerId}`, err);
            }
        });

        /**
         * Action listener for Frontiers-based handshakes.
         * Uses binary frontiers to identify what a remote peer is missing.
         */
        getHandshake((receivedFrontierBytes: any, peerId: string) => {
            if (this.isDestroyed) return;
            this.log(`Handshake received from ${peerId}`);
            
            try {
                // Ensure received bytes are converted to Uint8Array
                const bytes = new Uint8Array(receivedFrontierBytes);
                
                // Decode binary frontiers
                const frontiers = decodeFrontiers(bytes);
                
                if (this.options.enableDebugLogs) {
                    logger.debug(`[LoroProvider] Handshake Detail from ${peerId}:`, {
                        receivedFrontiers: frontiers.map(f => `${f.counter}@${f.peer}`),
                        myPeerId: this.doc.peerIdStr,
                        myFrontiers: this.doc.frontiers().map(f => `${f.counter}@${f.peer}`)
                    });
                }

                // Convert to VersionVector (needed for export)
                const vv = this.doc.frontiersToVV(frontiers);
                this.peerFrontiers.set(peerId, vv as any);
                
                // Calculate and send missing delta using the converted VersionVector
                const deltaBuffer = this.doc.export({ mode: 'update', from: vv as any });
                if (deltaBuffer.byteLength > 0) {
                    this.sendUpdate(deltaBuffer, peerId);
                }

                // Signal that our side of this handshake session is complete.
                // Triggers the manifest exchange via the SyncOrchestrator.
                this.notifySyncComplete();
            } catch (e) {
                logger.warn(`[LoroProvider] Frontiers lookup failed from ${peerId}. Initiating Version Vector fallback negotiation.`);
                try {
                    // Export our actual Version Vector directly from Loro
                    const myVV = this.doc.frontiersToVV(this.doc.frontiers());
                    this.sendVVReq(Array.from(myVV.encode()), peerId);
                } catch (fallbackErr) {
                    // Absolute last resort for pure genesis/master reset corruption
                    logger.error(`[LoroProvider] Version Vector fallback failed. Sending destructive snapshot to ${peerId}.`, fallbackErr);
                    this.sendSnapshot(this.doc.export({ mode: 'snapshot' }), peerId);
                }
            }
        });

        /**
         * Action listener for Version Vector sync requests (Fallback Mode).
         * Triggered if a Frontiers-based lookup fails due to missing history.
         */
        getVVReq(async (receivedBytes: any, peerId: string) => {
            if (this.isDestroyed) return;
            this.log(`Received VV Request Fallback from ${peerId}. Exporting missing delta...`);
            
            try {
                // 1. Decode remote peer's Version Vector using dynamic import for WASM safety
                const bytes = new Uint8Array(receivedBytes);
                const loroWasm = await import('loro-crdt') as any;
                const remoteVV = loroWasm.VersionVector.decode(bytes);
                
                // 2. Export delta of what they are missing
                const deltaBuffer = this.doc.export({ mode: 'update', from: remoteVV });
                if (deltaBuffer.byteLength > 0) {
                    this.sendUpdate(deltaBuffer, peerId);
                }

                // 3. Send our VV back so they can export what WE are missing
                const myVV = this.doc.frontiersToVV(this.doc.frontiers());
                this.sendVVRes(Array.from(myVV.encode()), peerId);
            } catch (e) {
                logger.error(`[LoroProvider] getVVReq calculation failed for ${peerId}`, e);
            }
        });

        /**
         * Action listener for Version Vector sync responses (Fallback Mode Completion).
         */
        getVVRes(async (receivedBytes: any, peerId: string) => {
            if (this.isDestroyed) return;
            this.log(`Received VV Response Fallback from ${peerId}. Exporting final delta...`);
            
            try {
                // 1. Decode remote peer's Version Vector using dynamic import for WASM safety
                const bytes = new Uint8Array(receivedBytes);
                const loroWasm = await import('loro-crdt') as any;
                const remoteVV = loroWasm.VersionVector.decode(bytes);
                
                const deltaBuffer = this.doc.export({ mode: 'update', from: remoteVV as any });
                if (deltaBuffer.byteLength > 0) {
                    this.sendUpdate(deltaBuffer, peerId);
                }

                // Signal completion for the fallback path
                this.notifySyncComplete();
            } catch (e) {
                logger.error(`[LoroProvider] getVVRes calculation failed for ${peerId}`, e);
            }
        });

        /**
         * Action listener for PANIC messages.
         * Triggered by a peer when they encounter an unrecoverable update import error.
         */
        getPanic((_, peerId: string) => {
            if (this.isDestroyed) return;
            this.log(`PANIC received from ${peerId}. Sending full snapshot.`);
            this.sendSnapshot(this.doc.export({ mode: 'snapshot' }), peerId);
        });

        /**
         * Action listener for content discovery probes (f-probe).
         * Used to locate peers holding specific file hashes.
         */
        getProbe((hash: string, peerId: string) => {
            if (this.isDestroyed || !this.onProbeCallback) return;
            this.onProbeCallback(hash, peerId);
        });

        /**
         * Action listener for content discovery probe responses (f-probe-res).
         */
        getProbeRes((payload: { hash: string, loroId: string }, peerId: string) => {
            if (this.isDestroyed || !this.onProbeResCallback) return;
            this.onProbeResCallback(payload.hash, payload.loroId);
        });

        /**
         * Action listener for sub-document (note) incremental updates.
         * Used for high-traffic multiplexed streams that bypass the main doc loop.
         */
        getNoteUpdate((payload: any, peerId: string) => {
            if (this.isDestroyed || !this.onNoteUpdateCallback) return;
            this.log(`Received remote update for note ${payload.nodeId} from ${peerId}`);
            this.onNoteUpdateCallback(payload.nodeId, new Uint8Array(payload.update));
        });

        /**
         * Action listener for note missing requests.
         */
        getNoteRequest((nodeId: any, peerId: string) => {
            if (this.isDestroyed || !this.onNoteRequestCallback) return;
            this.onNoteRequestCallback(nodeId, peerId);
        });

        /**
         * Action listener for note full snapshots (responses).
         */
        getNoteSnapshot((payload: any, peerId: string) => {
            if (this.isDestroyed || !this.onNoteUpdateCallback) return;
            this.log(`Received snapshot for note ${payload.nodeId} from ${peerId}`);
            this.onNoteUpdateCallback(payload.nodeId, new Uint8Array(payload.snapshot));
        });

        /**
         * Action listener for note manifest exchange.
         * Received during peer join handshake. Contains a compact map of
         * nodeId → { hash, frontiers } for all notes the remote peer knows about.
         */
        getNoteManifest((payload: any, peerId: string) => {
            if (this.isDestroyed || !this.onNoteManifestCallback) return;
            
            // Reconstruct Map and Uint8Array from JSON-safe transport format
            const manifest = new Map<string, { hash: string, frontiers: Uint8Array }>();
            for (const entry of payload.entries) {
                manifest.set(entry.nodeId, {
                    hash: entry.hash,
                    frontiers: new Uint8Array(entry.frontiers),
                });
            }
            this.onNoteManifestCallback(manifest, peerId);
        });

        /**
         * Action listener for note snapshot reset.
         * Received when a peer determines content is identical but frontiers differ,
         * and wants to converge both peers to a single canonical frontier.
         * The receiving peer must verify the hash guard before applying.
         */
        getNoteReset((payload: any, peerId: string) => {
            if (this.isDestroyed || !this.onNoteResetCallback) return;
            this.onNoteResetCallback(
                payload.nodeId,
                payload.resetHash,
                new Uint8Array(payload.snapshot)
            );
        });

        /**
         * Action listener for ephemeral presence data.
         * Updates both the internal peer list and the Loro EphemeralStore.
         */
        getPresence((data: any, peerId: string) => {
            if (this.isDestroyed) return;
            
            // 1. Update Provider's internal peer list (for settings/UI)
            const peerInfo: PeerInfo = {
                id: data.id || peerId,
                peerId: peerId, // The Trystero ID
                name: data.name || 'Unknown Peer',
                ip: data.ip,
                port: data.port,
                isHost: data.isHost,
                source: this.options.source
            };
            this.peers.set(peerId, peerInfo);
            
            // 2. Update Loro's EphemeralStore (for Editor cursors)
            // Note: use the real peerId from trystero as the key if id is missing
            const peerIdStr = data.id || peerId;
            this.ephemeral.set(peerIdStr, data);
            
            this.onPeerUpdateCallbacks.forEach(cb => cb());
        });
    }

    /**
     * Sets up the synchronization logic for the main Loro document.
     * This includes the initial handshake when a peer joins and subscribing to local document changes.
     */
    private setupSync() {
        /**
         * Peer Join Listener.
         * Initiates the synchronization handshake by sending our current Loro Frontiers.
         */
        this.room.onPeerJoin(async (peerId: string) => {
            if (this.isDestroyed) return;
            this.log(`Incoming Peer Join: ${peerId}. Preparing handshake...`);

            try {
                // 1. Calculate our current state
                const frontiers = this.doc.frontiers();
                const frontiersArray = Array.from(encodeFrontiers(frontiers));
                
                // 2. Transmit Handshake
                this.log(`Sending Handshake to ${peerId} (Frontiers: ${frontiersArray.length} bytes)`);
                this.sendHandshake(frontiersArray, peerId);

                // 3. Send Presence to the joining peer immediately so they see our name
                const myPresence = this.ephemeral.get(this.doc.peerIdStr) as Record<string, any>;
                if (myPresence) {
                    this.sendPresence({
                        id: this.doc.peerIdStr,
                        ...myPresence
                    }, peerId);
                }
            } catch (e) {
                logger.error(`[LoroProvider] Handshake initialization failed for ${peerId}`, e);
            }
        });

        /**
         * Peer Leave Listener.
         * Cleans up the peer list when a WebRTC connection is lost.
         */
        this.room.onPeerLeave((peerId: string) => {
            if (this.isDestroyed) return;
            if (this.peers.has(peerId)) {
                const peer = this.peers.get(peerId);
                this.log(`Peer Leave: ${peer?.name || peerId} (Trystero ID: ${peerId})`);
                this.peers.delete(peerId);
                this.peerFrontiers.delete(peerId);
                this.onPeerUpdateCallbacks.forEach(cb => cb());
            }
        });

        // Capture the initial VV checkpoint before any local updates are tracked
        this.lastFlushedVV = this.doc.frontiersToVV(this.doc.frontiers());

        /**
         * Local Update Subscriber.
         * Instead of buffering raw update blobs, we simply track that pending changes
         * exist and their approximate size. At flush time, we re-export a single merged
         * delta from the doc using the stored VV checkpoint — this produces exactly one
         * properly-framed Loro binary per flush interval regardless of how many keystrokes.
         */
        const unsub = this.doc.subscribeLocalUpdates(update => {
            if (this.isDestroyed) return;
            this.pendingBytes += update.byteLength;
            
            // Critical Flush: If pending exceeds threshold, flush immediately to prevent memory pressure
            if (this.pendingBytes > DEV_CONFIG.network.updateBufferFlushThresholdBytes) {
                this.flushUpdates();
            } else if (!this.throttleTimer) {
                // Otherwise, use a timer to batch updates within the configured frequency
                const interval = this.options.syncDeltaFrequency ?? DEV_CONFIG.network.defaultSyncDeltaFrequencyMs;
                this.throttleTimer = setTimeout(() => this.flushUpdates(), interval);
            }
        });
        this.unsubs.push(unsub);
    }

    /**
     * Flushes pending local changes to the network as a single merged delta.
     * 
     * Instead of buffering raw Loro update blobs (which can't be concatenated without
     * corrupting checksums), we re-export a single delta from the doc using the stored
     * VersionVector checkpoint. This produces exactly ONE properly-framed Loro binary
     * per flush, regardless of how many individual updates accumulated.
     */
    private flushUpdates() {
        if (this.isDestroyed || this.pendingBytes === 0) return;
        
        if (this.throttleTimer) {
            clearTimeout(this.throttleTimer);
            this.throttleTimer = null;
        }

        try {
            // Re-export a single merged delta covering all changes since the last checkpoint
            const delta = this.doc.export({ mode: 'update', from: this.lastFlushedVV });
            if (delta.byteLength > 0) {
                this.sendUpdate(delta);
            }
        } catch (e) {
            logger.error('[LoroProvider] Update Flush failed', e);
        } finally {
            // Advance the checkpoint to the current doc state
            this.lastFlushedVV = this.doc.frontiersToVV(this.doc.frontiers());
            this.pendingBytes = 0;
            this.notifySyncComplete();
        }
    }

    /**
     * Sets up presence tracking (cursors/selection) using Loro's EphemeralStore.
     * Local changes are broadcast, and a periodic heartbeat ensures state consistency.
     */
    private setupPresence() {
        /**
         * Ephemeral Store Subscriber.
         * Immediately broadcasts presence changes (cursors, selection) to all peers.
         */
        const unsub = this.ephemeral.subscribe(() => {
            if (this.isDestroyed) return;
            const myPresence = this.ephemeral.get(this.doc.peerIdStr) as Record<string, any>;
            if (myPresence) {
                this.sendPresence({
                    id: this.doc.peerIdStr,
                    ...myPresence
                });
            }
        });
        this.unsubs.push(unsub);

        // Send initial presence immediately to all existing peers
        const myPresence = this.ephemeral.get(this.doc.peerIdStr) as Record<string, any>;
        if (myPresence) {
            this.sendPresence({
                id: this.doc.peerIdStr,
                ...myPresence
            });
        }

        /**
         * Presence Heartbeat.
         * Periodically re-broadcasts presence to ensure late-joiners receive current state.
         */
        const interval = setInterval(() => {
            if (this.isDestroyed) {
                clearInterval(interval);
                return;
            }
            const myPresence = this.ephemeral.get(this.doc.peerIdStr) as Record<string, any>;
            if (myPresence) {
                this.sendPresence({
                    id: this.doc.peerIdStr,
                    ...myPresence
                });
            }
        }, 10000);
    }

    /**
     * @deprecated Replaced by automatic Frontiers-based handshake flow in setupSync.
     */
    private async syncWithPeer(peerId: string) {
        // No longer used
    }

    /**
     * Registered callback for when the list of connected peers changes.
     */
    public onPeerUpdate(callback: () => void) {
        this.onPeerUpdateCallbacks.add(callback);
    }

    /**
     * Registered callback for when the connection status changes.
     */
    public onStatusChanged(callback: (status: ConnectionStatus) => void) {
        this.onStatusChangedCallbacks.add(callback);
    }

    /** Callback handle for incoming file discovery probes. */
    private onProbeCallback: ((hash: string, peerId: string) => void) | null = null;
    /** Callback handle for incoming file discovery probe responses. */
    private onProbeResCallback: ((hash: string, peerId: string) => void) | null = null;

    /**
     * Sets up callbacks for the 'probe' mechanism (used for file/asset discovery).
     */
    public setProbeCallbacks(onProbe: (hash: string, peerId: string) => void, onProbeRes: (hash: string, peerId: string) => void) {
        this.onProbeCallback = onProbe;
        this.onProbeResCallback = onProbeRes;
    }

    /**
     * Registered callback for when a sync session (importing updates/snapshots) completes.
     */
    public onSyncSessionComplete(callback: () => void) {
        this.onSyncSessionCompleteCallbacks.add(callback);
    }

    /**
     * Notifies all listeners that a synchronization cycle has finished.
     */
    private notifySyncComplete() {
        this.onSyncSessionCompleteCallbacks.forEach(cb => cb());
    }

    /**
     * Debounced wrapper around notifySyncComplete for use in the getUpdate path.
     *
     * Purpose: When a burst of root-doc deltas is received (e.g. initial catch-up),
     * this fires notifySyncComplete ONCE after the burst settles, ensuring the note
     * manifest exchange is triggered even when no explicit handshake message was received.
     *
     * Debounce window: 3s — long enough to cover typical burst sync, short enough
     * to not delay manifest exchange perceptibly on slow connections.
     */
    private debouncedNotifySyncComplete(): void {
        if (this.updateSyncTimer) clearTimeout(this.updateSyncTimer);
        this.updateSyncTimer = setTimeout(() => {
            this.updateSyncTimer = null;
            this.notifySyncComplete();
        }, 3000);
    }

    /**
     * Broadcasts a discovery probe for a specific content hash.
     */
    public broadcastProbe(hash: string) {
        this.sendProbe(hash);
    }

    /**
     * Replies to a discovery probe, indicating ownership of a content hash.
     */
    public replyToProbe(hash: string, targetPeerId: string) {
        this.sendProbeRes({ hash, loroId: this.doc.peerIdStr }, targetPeerId);
    }

    /**
     * Retrieves the list of currently known P2P peers.
     */
    public getPeers(): PeerInfo[] {
        return Array.from(this.peers.values());
    }

    /**
     * Finds a peer by their Loro PeerID string.
     */
    public getPeerByLoroId(loroId: string): PeerInfo | undefined {
        for (const peer of this.peers.values()) {
            if (peer.id === loroId) return peer;
        }
        return undefined;
    }

    /**
     * Returns the human-readable source/strategy type (e.g., "Local", "MQTT").
     */
    public getSourceType(): string {
        return this.options.source.charAt(0).toUpperCase() + this.options.source.slice(1);
    }

    // --- Note Sync Multiplexing ---

    /**
     * Sets up callbacks for sub-document (note) synchronization.
     * Note sync is bypassed through the main document for granular control over large vaults.
     */
    public setNoteSyncCallbacks(
        onUpdate: (nodeId: string, update: Uint8Array) => void
    ) {
        this.onNoteUpdateCallback = onUpdate;
    }

    public setNoteRequestCallback(cb: (nodeId: string, peerId: string) => void) {
        this.onNoteRequestCallback = cb;
    }

    /**
     * Registers a callback for incoming note manifests from remote peers.
     * @param cb - Callback receiving the parsed manifest and the sender's peerId.
     */
    public setNoteManifestCallback(
        cb: (manifest: Map<string, { hash: string, frontiers: Uint8Array }>, peerId: string) => void
    ) {
        this.onNoteManifestCallback = cb;
    }

    /**
     * Registers a callback for incoming note snapshot resets.
     * @param cb - Callback receiving the nodeId, resetHash, and snapshot bytes.
     */
    public setNoteResetCallback(
        cb: (nodeId: string, resetHash: string, snapshot: Uint8Array) => void
    ) {
        this.onNoteResetCallback = cb;
    }

    /**
     * Broadcasts an incremental update for a specific note.
     */
    public broadcastNoteUpdate(nodeId: string, update: Uint8Array) {
        if (this.isDestroyed) return;
        // Convert Uint8Array to plain Array for JSON-safe Trystero transport
        this.sendNoteUpdate({ nodeId, update: Array.from(update) });
    }

    /**
     * Broadcasts the local note manifest to a specific peer or all peers.
     * The manifest contains { nodeId, hash, frontiers } for each note,
     * enabling the receiver to determine which notes need delta sync.
     *
     * @param manifest - Map of nodeId to { hash, frontiers }.
     * @param targetPeerId - Optional. If provided, sends only to this peer.
     */
    public broadcastNoteManifest(
        manifest: Map<string, { hash: string, frontiers: Uint8Array }>,
        targetPeerId?: string
    ) {
        if (this.isDestroyed) return;
        // Convert to JSON-safe format (Map and Uint8Array are not JSON-serializable)
        const entries = Array.from(manifest.entries()).map(([nodeId, meta]) => ({
            nodeId,
            hash: meta.hash,
            frontiers: Array.from(meta.frontiers),
        }));
        const payload = { entries };
        if (targetPeerId) {
            this.sendNoteManifest(payload, targetPeerId);
        } else {
            this.sendNoteManifest(payload);
        }
    }

    /**
     * Sends a canonical snapshot reset for a specific note to a target peer.
     * Used to converge frontiers when content is identical but histories differ.
     *
     * @param nodeId - The Loro tree node ID of the note.
     * @param resetHash - The content hash at the time the reset was decided.
     * @param snapshot - The canonical LoroDoc snapshot bytes.
     * @param targetPeerId - The peer to send the reset to.
     */
    public sendNoteResetTo(
        nodeId: string, resetHash: string, snapshot: Uint8Array, targetPeerId: string
    ) {
        if (this.isDestroyed) return;
        this.sendNoteReset({
            nodeId,
            resetHash,
            snapshot: Array.from(snapshot),
        }, targetPeerId);
    }

    /**
     * Broadcast arbitrary data to all connected peers in the room.
     * Fulfills the Provider interface expected by ProviderManager.
     */
    public broadcast(data: Uint8Array) {
        if (this.isDestroyed) return;
        this.sendUpdate(data);
    }

    /**
     * Clean up all listeners, intervals, and leave the Trystero room.
     */
    public destroy() {
        this.isDestroyed = true;
        if (this.throttleTimer) clearTimeout(this.throttleTimer);
        if (this.updateSyncTimer) clearTimeout(this.updateSyncTimer);
        this.unsubs.forEach(unsub => {
            try { unsub(); } catch (e) {}
        });
        this.unsubs = [];
        this.onPeerUpdateCallbacks.clear();
        this.onStatusChangedCallbacks.clear();
        this.room.leave();
    }

    /**
     * Throttles received update logging to prevent log spam during high-traffic sync sessions.
     */
    private throttledLog(bytes: number) {
        this.logStats.updates++;
        this.logStats.bytes += bytes;
        
        const now = Date.now();
        if (now - this.lastLogTime > 5000) {
            this.log(`Received ${this.logStats.updates} updates (${(this.logStats.bytes / 1024).toFixed(2)} KB) in last 5s`);
            this.logStats = { updates: 0, bytes: 0 };
            this.lastLogTime = now;
        }
    }

    /**
     * Internal debug logger, only outputs if enableDebugLogs is set.
     */
    private log(msg: string) {
        if (this.options.enableDebugLogs) {
            logger.debug(`[LoroProvider] ${msg}`);
        }
    }
}
