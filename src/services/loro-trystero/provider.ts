import { LoroDoc, EphemeralStore, LoroEventBatch, encodeFrontiers, decodeFrontiers } from 'loro-crdt';
import { logger } from '../logger.service';
import { PeerInfo, ConnectionStatus, NoteUpdatePayload, NoteSyncRequestPayload } from '../p2p-types';

export interface LoroProviderOptions {
    roomName: string;
    clientId: string; // our peerIdStr
    source: PeerInfo['source'];
    enableDebugLogs?: boolean;
    syncDeltaFrequency?: number;
}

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
                // If version is incompatible (e.g. after a Master Reset), send full snapshot
                logger.warn(`[LoroProvider] Handshake failed from ${peerId}, sending snapshot.`, e);
                this.sendSnapshot(this.doc.export({ mode: 'snapshot' }), peerId);
            }
        });

        getPanic((_, peerId: string) => {
            if (this.isDestroyed) return;
            this.log(`PANIC received from ${peerId}. Sending full snapshot.`);
            this.sendSnapshot(this.doc.export({ mode: 'snapshot' }), peerId);
        });

        getProbe((hash: string, peerId: string) => {
            if (this.isDestroyed || !this.onProbeCallback) return;
            this.onProbeCallback(hash, peerId);
        });

        getProbeRes((payload: { hash: string, loroId: string }, peerId: string) => {
            if (this.isDestroyed || !this.onProbeResCallback) return;
            this.onProbeResCallback(payload.hash, payload.loroId);
        });

        // IMPORTANT: Trystero JSON-serializes object payloads, which mangles Uint8Array
        // into plain objects like {"0":1,"1":2,...}. We must reconstruct Uint8Array on receive
        // and convert to Array<number> on send (see broadcastNoteUpdate, requestNoteSync, etc.)

        getNoteUpdate((payload: any, peerId: string) => {
            if (this.isDestroyed || !this.onNoteUpdateCallback) return;
            this.onNoteUpdateCallback(payload.nodeId, new Uint8Array(payload.update));
        });

        getNoteSyncReq((payload: any, peerId: string) => {
            if (this.isDestroyed || !this.onNoteSyncReqCallback) return;
            this.onNoteSyncReqCallback(payload.nodeId, new Uint8Array(payload.vv), peerId);
        });

        getNoteSyncRes((payload: any, peerId: string) => {
            if (this.isDestroyed || !this.onNoteUpdateCallback) return;
            // A sync response is just a large update (delta)
            this.onNoteUpdateCallback(payload.nodeId, new Uint8Array(payload.update));
        });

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

    private setupSync() {
        this.room.onPeerJoin((peerId: string) => {
            if (this.isDestroyed) return;
            this.log(`Peer joined: ${peerId}`);
            // Mode 1: Handshake
            // Use Frontiers for network efficiency. Encode them safely as binary arrays
            // to bypass BigInt JSON stringify errors and WASM pointer issues.
            const frontiersArray = Array.from(encodeFrontiers(this.doc.frontiers()));
            this.sendHandshake(frontiersArray, peerId);
        });

        // Mode 2: Optimized Live Stream (Throttled)
        const unsub = this.doc.subscribeLocalUpdates(update => {
            if (this.isDestroyed) return;
            this.updateBuffer.push(update);
            this.bufferSize += update.byteLength;
            
            // Critical Flush: If buffer > 50KB, flush immediately
            if (this.bufferSize > 50 * 1024) {
                this.flushUpdates();
            } else if (!this.throttleTimer) {
                const interval = (this.options as any).syncDeltaFrequency || 1000;
                this.throttleTimer = setTimeout(() => this.flushUpdates(), interval);
            }
        });
        this.unsubs.push(unsub);
    }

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

        // Periodic broadcast as fallback/heartbeat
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

    public onPeerUpdate(callback: () => void) {
        this.onPeerUpdateCallbacks.add(callback);
    }

    public onStatusChanged(callback: (status: ConnectionStatus) => void) {
        this.onStatusChangedCallbacks.add(callback);
    }

    private onProbeCallback: ((hash: string, peerId: string) => void) | null = null;
    private onProbeResCallback: ((hash: string, peerId: string) => void) | null = null;

    public setProbeCallbacks(onProbe: (hash: string, peerId: string) => void, onProbeRes: (hash: string, peerId: string) => void) {
        this.onProbeCallback = onProbe;
        this.onProbeResCallback = onProbeRes;
    }

    public onSyncSessionComplete(callback: () => void) {
        this.onSyncSessionCompleteCallbacks.add(callback);
    }

    private notifySyncComplete() {
        this.onSyncSessionCompleteCallbacks.forEach(cb => cb());
    }

    public broadcastProbe(hash: string) {
        this.sendProbe(hash);
    }

    public replyToProbe(hash: string, targetPeerId: string) {
        this.sendProbeRes({ hash, loroId: this.doc.peerIdStr }, targetPeerId);
    }

    public getPeers(): PeerInfo[] {
        return Array.from(this.peers.values());
    }

    public getPeerByLoroId(loroId: string): PeerInfo | undefined {
        for (const peer of this.peers.values()) {
            if (peer.id === loroId) return peer;
        }
        return undefined;
    }

    // --- Note Sync Multiplexing ---

    public setNoteSyncCallbacks(
        onUpdate: (nodeId: string, update: Uint8Array) => void,
        onSyncReq: (nodeId: string, vv: Uint8Array, peerId: string) => void
    ) {
        this.onNoteUpdateCallback = onUpdate;
        this.onNoteSyncReqCallback = onSyncReq;
    }

    public broadcastNoteUpdate(nodeId: string, update: Uint8Array) {
        if (this.isDestroyed) return;
        // Convert Uint8Array to plain Array for JSON-safe Trystero transport
        this.sendNoteUpdate({ nodeId, update: Array.from(update) });
    }

    public requestNoteSync(nodeId: string, vv: Uint8Array, targetPeerId?: string) {
        if (this.isDestroyed) return;
        const payload = { nodeId, vv: Array.from(vv) };
        if (targetPeerId) {
            this.sendNoteSyncReq(payload, targetPeerId);
        } else {
            this.sendNoteSyncReq(payload);
        }
    }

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

    private log(msg: string) {
        if (this.options.enableDebugLogs) {
            logger.debug(`[LoroProvider] ${msg}`);
        }
    }
}
