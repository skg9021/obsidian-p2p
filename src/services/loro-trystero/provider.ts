import { LoroDoc, EphemeralStore, LoroEventBatch } from 'loro-crdt';
import { logger } from '../logger.service';
import { PeerInfo, ConnectionStatus } from '../p2p-types';

export interface LoroProviderOptions {
    roomName: string;
    clientId: string; // our peerIdStr
    source: PeerInfo['source'];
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

        this.sendUpdate = sendUpdate;
        this.sendSnapshot = sendSnapshot;
        this.sendPresence = sendPresence;

        getUpdate((data: Uint8Array, peerId: string) => {
            if (this.isDestroyed) return;
            this.doc.import(data);
            this.log(`Imported update from ${peerId} (${data.byteLength} bytes)`);
        });

        getSnapshot((data: Uint8Array, peerId: string) => {
            if (this.isDestroyed) return;
            this.doc.import(data);
            this.log(`Imported snapshot from ${peerId} (${data.byteLength} bytes)`);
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

    private log(msg: string) {
        logger.debug(`[LoroProvider] ${msg}`);
    }
}
