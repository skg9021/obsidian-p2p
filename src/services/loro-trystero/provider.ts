import { LoroDoc, EphemeralStore, LoroEventBatch } from 'loro-crdt';
import { logger } from '../logger.service';
import { PeerInfo, ConnectionStatus, NoteUpdatePayload, NoteSyncRequestPayload } from '../p2p-types';

export interface LoroProviderOptions {
    roomName: string;
    clientId: string; // our peerIdStr
    source: PeerInfo['source'];
    enableDebugLogs?: boolean;
}

export class LoroProvider {
    private isDestroyed = false;
    private status: ConnectionStatus = 'disconnected';
    private onPeerUpdateCallbacks: Set<() => void> = new Set();
    private onStatusChangedCallbacks: Set<(status: ConnectionStatus) => void> = new Set();
    
    // Mapping of internal trystero peerId to our PeerInfo
    private peers: Map<string, PeerInfo> = new Map();

    private sendUpdate: any;
    private sendSnapshot: any;
    private sendPresence: any;
    private sendNoteUpdate: any;
    private sendNoteSyncReq: any;
    private sendNoteSyncRes: any;

    private onNoteUpdateCallback: ((nodeId: string, update: Uint8Array) => void) | null = null;
    private onNoteSyncReqCallback: ((nodeId: string, vv: Uint8Array, peerId: string) => void) | null = null;

    private logStats = { updates: 0, bytes: 0 };
    private lastLogTime = Date.now();

    constructor(
        public doc: LoroDoc,
        public room: any, // Trystero room
        public ephemeral: EphemeralStore,
        private options: LoroProviderOptions
    ) {
        this.setupActions();
        this.setupSync();
        this.setupPresence();
    }

    private setupActions() {
        // Initialize all actions once to prevent listener leaks and state issues
        const [sendUpdate, getUpdate] = this.room.makeAction('loro-upd');
        const [sendSnapshot, getSnapshot] = this.room.makeAction('loro-snap');
        const [sendPresence, getPresence] = this.room.makeAction('presence');
        const [sendNoteUpdate, getNoteUpdate] = this.room.makeAction('n-upd');
        const [sendNoteSyncReq, getNoteSyncReq] = this.room.makeAction('n-sync-req');
        const [sendNoteSyncRes, getNoteSyncRes] = this.room.makeAction('n-sync-res');

        this.sendUpdate = sendUpdate;
        this.sendSnapshot = sendSnapshot;
        this.sendPresence = sendPresence;
        this.sendNoteUpdate = sendNoteUpdate;
        this.sendNoteSyncReq = sendNoteSyncReq;
        this.sendNoteSyncRes = sendNoteSyncRes;

        getUpdate((data: Uint8Array, peerId: string) => {
            if (this.isDestroyed) return;
            this.doc.import(data);
            this.throttledLog(data.byteLength);
        });

        getSnapshot((data: Uint8Array, peerId: string) => {
            if (this.isDestroyed) return;
            this.doc.import(data);
            this.log(`Imported snapshot from ${peerId} (${data.byteLength} bytes)`);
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
            this.log(`Peer joined: ${peerId}`);
            this.syncWithPeer(peerId);
        });

        // Subscribe to local doc changes
        this.doc.subscribeLocalUpdates(update => {
            if (this.isDestroyed) return;
            this.sendUpdate(update);
        });
    }

    private setupPresence() {
        // Subscribe to ALL local EphemeralStore changes (including cursors)
        // and broadcast them immediately to all peers.
        this.ephemeral.subscribe(() => {
            if (this.isDestroyed) return;
            const myPresence = this.ephemeral.get(this.doc.peerIdStr) as Record<string, any>;
            if (myPresence) {
                this.sendPresence({
                    id: this.doc.peerIdStr,
                    ...myPresence
                });
            }
        });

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
        // Full snapshot exchange on join
        const snapshot = this.doc.export({ mode: 'snapshot' });
        this.sendSnapshot(snapshot, peerId);
    }

    public onPeerUpdate(callback: () => void) {
        this.onPeerUpdateCallbacks.add(callback);
    }

    public onStatusChanged(callback: (status: ConnectionStatus) => void) {
        this.onStatusChangedCallbacks.add(callback);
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
