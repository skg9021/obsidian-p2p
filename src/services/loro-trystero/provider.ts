import { LoroDoc, EphemeralStore, LoroEventBatch, encodeFrontiers, decodeFrontiers } from 'loro-crdt';
import { logger } from '../logger.service';
import { PeerInfo, ConnectionStatus, NoteUpdatePayload, NoteSyncRequestPayload } from '../p2p-types';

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
    private isDestroyed = false;
    private status: ConnectionStatus = 'disconnected';
    private onPeerUpdateCallbacks: Set<() => void> = new Set();
    private onStatusChangedCallbacks: Set<(status: ConnectionStatus) => void> = new Set();
    private onSyncSessionCompleteCallbacks: Set<() => void> = new Set();
    
    // Mapping of internal trystero peerId to our PeerInfo
    private peers: Map<string, PeerInfo> = new Map();

    private sendUpdate: any;
    private sendSnapshot: any;
    private sendPresence: any;
    private sendHandshake: any;
    private sendPanic: any;
    private sendProbe: any;
    private sendProbeRes: any;
    private sendNoteUpdate: any;
    private sendNoteSyncReq: any;
    private sendNoteSyncRes: any;
    private sendVVReq: any;
    private sendVVRes: any;

    private peerFrontiers: Map<string, Uint8Array> = new Map();
    private updateBuffer: Uint8Array[] = [];
    private bufferSize: number = 0;
    private throttleTimer: any = null;

    private onNoteUpdateCallback: ((nodeId: string, update: Uint8Array) => void) | null = null;
    private onNoteSyncReqCallback: ((nodeId: string, vv: Uint8Array, peerId: string) => void) | null = null;

    private logStats = { updates: 0, bytes: 0 };
    private lastLogTime = Date.now();

    private unsubs: (() => void)[] = [];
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
        const [sendNoteSyncReq, getNoteSyncReq] = this.room.makeAction('n-sync-req');
        const [sendNoteSyncRes, getNoteSyncRes] = this.room.makeAction('n-sync-res');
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
        this.sendNoteSyncReq = sendNoteSyncReq;
        this.sendNoteSyncRes = sendNoteSyncRes;
        this.sendVVReq = sendVVReq;
        this.sendVVRes = sendVVRes;

        // Listener for incremental document updates from peers
        getUpdate((data: Uint8Array, peerId: string) => {
            if (this.isDestroyed) return;
            try {
                this.doc.import(data);
                this.throttledLog(data.byteLength);
            } catch (err) {
                logger.error(`[LoroProvider] Import error from ${peerId}. Triggering PANIC.`, err);
                this.sendPanic({}, peerId);
            }
        });

        // Listener for full document snapshots (usually sent after a PANIC or failed handshake)
        getSnapshot((data: Uint8Array, peerId: string) => {
            if (this.isDestroyed) return;
            try {
                this.doc.import(data);
                this.log(`Imported full snapshot from ${peerId} (${data.byteLength} bytes)`);
                this.notifySyncComplete();
            } catch (err) {
                logger.error(`[LoroProvider] Snapshot import failed from ${peerId}`, err);
            }
        });

        // Listener for initial sync handshakes using Frontiers/VersionVectors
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

        getVVRes(async (receivedBytes: any, peerId: string) => {
            if (this.isDestroyed) return;
            this.log(`Received VV Response Fallback from ${peerId}. Exporting final delta...`);
            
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
            } catch (e) {
                logger.error(`[LoroProvider] getVVRes calculation failed for ${peerId}`, e);
            }
        });

        // Listener for PANIC messages (sent when a peer cannot apply an update)
        getPanic((_, peerId: string) => {
            if (this.isDestroyed) return;
            this.log(`PANIC received from ${peerId}. Sending full snapshot.`);
            this.sendSnapshot(this.doc.export({ mode: 'snapshot' }), peerId);
        });

        // Listener for file discovery probes
        getProbe((hash: string, peerId: string) => {
            if (this.isDestroyed || !this.onProbeCallback) return;
            this.onProbeCallback(hash, peerId);
        });

        // Listener for file discovery probe responses
        getProbeRes((payload: { hash: string, loroId: string }, peerId: string) => {
            if (this.isDestroyed || !this.onProbeResCallback) return;
            this.onProbeResCallback(payload.hash, payload.loroId);
        });

        // IMPORTANT: Trystero JSON-serializes object payloads, which mangles Uint8Array
        // into plain objects like {"0":1,"1":2,...}. We must reconstruct Uint8Array on receive
        // and convert to Array<number> on send (see broadcastNoteUpdate, requestNoteSync, etc.)

        // Listener for multiplexed note updates
        getNoteUpdate((payload: any, peerId: string) => {
            if (this.isDestroyed || !this.onNoteUpdateCallback) return;
            this.onNoteUpdateCallback(payload.nodeId, new Uint8Array(payload.update));
        });

        // Listener for multiplexed note sync requests
        getNoteSyncReq((payload: any, peerId: string) => {
            if (this.isDestroyed || !this.onNoteSyncReqCallback) return;
            this.onNoteSyncReqCallback(payload.nodeId, new Uint8Array(payload.vv), peerId);
        });

        // Listener for multiplexed note sync responses (deltas)
        getNoteSyncRes((payload: any, peerId: string) => {
            if (this.isDestroyed || !this.onNoteUpdateCallback) return;
            // A sync response is just a large update (delta)
            this.onNoteUpdateCallback(payload.nodeId, new Uint8Array(payload.update));
        });

        // Listener for ephemeral presence data (cursors, names, etc.)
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
            } catch (e) {
                logger.error(`[LoroProvider] Handshake initialization failed for ${peerId}`, e);
            }
        });

        // Mode 2: Optimized Live Stream (Throttled)
        // Subscribe to local document changes and batch them into a buffer.
        const unsub = this.doc.subscribeLocalUpdates(update => {
            if (this.isDestroyed) return;
            this.updateBuffer.push(update);
            this.bufferSize += update.byteLength;
            
            // Critical Flush: If buffer > 50KB, flush immediately to prevent memory pressure
            if (this.bufferSize > 50 * 1024) {
                this.flushUpdates();
            } else if (!this.throttleTimer) {
                // Otherwise, use a timer to batch updates within the configured frequency
                const interval = (this.options as any).syncDeltaFrequency || 1000;
                this.throttleTimer = setTimeout(() => this.flushUpdates(), interval);
            }
        });
        this.unsubs.push(unsub);
    }

    /**
     * Flushes the current buffer of local updates to the network.
     * Combines multiple small updates into a single broadcast for efficiency.
     */
    private flushUpdates() {
        if (this.isDestroyed || this.updateBuffer.length === 0) return;
        
        if (this.throttleTimer) {
            clearTimeout(this.throttleTimer);
            this.throttleTimer = null;
        }

        // Loro often produces multiple small updates. 
        // We can join them or just send them in sequence.
        // Joining is safer for Loro's atomicity if they are from one commit.
        try {
            const combined = this.updateBuffer.length === 1 
                ? this.updateBuffer[0] 
                : this.joinUpdates(this.updateBuffer);
            
            this.sendUpdate(combined);
        } catch (e) {
            logger.error('[LoroProvider] Update Flush failed', e);
        } finally {
            this.updateBuffer = [];
            this.bufferSize = 0;
            this.notifySyncComplete();
        }
    }

    /**
     * Concatenates multiple Uint8Array updates into a single contiguous buffer.
     * @param updates Array of updates to join.
     * @returns A single Uint8Array containing all updates.
     */
    private joinUpdates(updates: Uint8Array[]): Uint8Array {
        // Simple concat for multiple binary updates
        const totalSize = updates.reduce((acc, u) => acc + u.byteLength, 0);
        const result = new Uint8Array(totalSize);
        let offset = 0;
        for (const u of updates) {
            result.set(u, offset);
            offset += u.byteLength;
        }
        return result;
    }

    /**
     * Sets up presence tracking (cursors/selection) using Loro's EphemeralStore.
     * Local changes are broadcast, and a periodic heartbeat ensures state consistency.
     */
    private setupPresence() {
        // Subscribe to ALL local EphemeralStore changes (including cursors)
        // and broadcast them immediately to all peers.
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

        // Fallback heartbeat listener to keep presence alive for late-joiners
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

    private async syncWithPeer(peerId: string) {
        // No longer used, replaced by Handshake flow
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

    private onProbeCallback: ((hash: string, peerId: string) => void) | null = null;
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

    // --- Note Sync Multiplexing ---

    /**
     * Sets up callbacks for sub-document (note) synchronization.
     * Note sync is bypassed through the main document for granular control over large vaults.
     */
    public setNoteSyncCallbacks(
        onUpdate: (nodeId: string, update: Uint8Array) => void,
        onSyncReq: (nodeId: string, vv: Uint8Array, peerId: string) => void
    ) {
        this.onNoteUpdateCallback = onUpdate;
        this.onNoteSyncReqCallback = onSyncReq;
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
     * Requests a sync for a specific note, providing the local VersionVector.
     * @param targetPeerId Optional specific peer to request from.
     */
    public requestNoteSync(nodeId: string, vv: Uint8Array, targetPeerId?: string) {
        if (this.isDestroyed) return;
        const payload = { nodeId, vv: Array.from(vv) };
        if (targetPeerId) {
            this.sendNoteSyncReq(payload, targetPeerId);
        } else {
            this.sendNoteSyncReq(payload);
        }
    }

    /**
     * Responds to a note sync request with the missing delta.
     */
    public sendNoteSyncResponse(nodeId: string, update: Uint8Array, targetPeerId: string) {
        if (this.isDestroyed) return;
        this.sendNoteSyncRes({ nodeId, update: Array.from(update) }, targetPeerId);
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
