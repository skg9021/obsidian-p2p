import { LoroDoc, EphemeralStore, LoroEventBatch } from 'loro-crdt';
import { logger } from '../logger.service';
import { PeerInfo, ConnectionStatus } from '../p2p-types';

export interface LoroProviderOptions {
    roomName: string;
    clientId: string; // our peerIdStr
}

export class LoroProvider {
    private isDestroyed = false;
    private status: ConnectionStatus = 'disconnected';
    private onPeerUpdateCallbacks: Set<() => void> = new Set();
    private onStatusChangedCallbacks: Set<(status: ConnectionStatus) => void> = new Set();
    
    // Mapping of internal trystero peerId to our PeerInfo
    private peers: Map<string, PeerInfo> = new Map();

    constructor(
        public doc: LoroDoc,
        public room: any, // Trystero room
        public ephemeral: EphemeralStore,
        private options: LoroProviderOptions
    ) {
        this.setupSync();
        this.setupPresence();
    }

    private setupSync() {
        // Step 1: Subscribe to room's peer join
        this.room.onPeerJoin((peerId: string) => {
            this.log(`Peer joined: ${peerId}`);
            // Trigger sync
            this.syncWithPeer(peerId);
        });

        // Use custom message type for Loro updates
        const [sendUpdate, getUpdate] = this.room.makeAction('loro-update');
        
        getUpdate((data: Uint8Array, peerId: string) => {
            if (this.isDestroyed) return;
            this.doc.import(data);
            this.log(`Imported update from ${peerId} (${data.byteLength} bytes)`);
        });

        // Subscribe to local doc changes
        this.doc.subscribe(event => {
            if (event.by === 'local') {
                // event.from exists on LoroEventBatch in 1.x
                const update = this.doc.export({ mode: 'update', from: (event as any).from });
                sendUpdate(update);
            }
        });
    }

    private setupPresence() {
        const [sendPresence, getPresence] = this.room.makeAction('presence');

        getPresence((data: any, peerId: string) => {
            if (this.isDestroyed) return;
            // Update local presence knowledge for this peer
            const peerInfo: PeerInfo = {
                id: data.id,
                name: data.name,
                ip: data.ip,
                port: data.port,
                isHost: data.isHost,
                source: 'unknown' // Will be filled by ProviderManager
            };
            this.peers.set(peerId, peerInfo);
            this.onPeerUpdateCallbacks.forEach(cb => cb());
        });

        // Periodically broadcast our presence
        setInterval(() => {
            if (this.isDestroyed) return;
            const myPresence = this.ephemeral.get(this.doc.peerIdStr) as Record<string, any>;
            if (myPresence) {
                sendPresence({
                    id: this.doc.peerIdStr,
                    ...myPresence
                });
            }
        }, 5000);
    }

    private async syncWithPeer(peerId: string) {
        // Full snapshot exchange on join
        const snapshot = this.doc.export({ mode: 'snapshot' });
        const [sendSnapshot] = this.room.makeAction('loro-snapshot-req');
        sendSnapshot(snapshot, peerId);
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

    public hasPeer(peerId: string): boolean {
        // Return true if we have a connection to this peerId (our string ID)
        for (const peer of this.peers.values()) {
            if (peer.id === peerId) return true;
        }
        return false;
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
