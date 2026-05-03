import { LoroDoc, EphemeralStore, encodeFrontiers, decodeFrontiers } from 'loro-crdt';
import { encode, decode } from '@msgpack/msgpack';
import { logger } from '../../utils/logger';
import { PeerInfo, ConnectionStatus } from '../../core/interfaces/p2p-types';
import { ILoroCore } from '../../core/interfaces';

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
    /** Human readable device name to use as a fallback */
    deviceName?: string;
}

/**
 * @deprecated This class is tightly coupled to both the transport and the protocol.
 * In Phase 3, it is being refactored into two distinct parts:
 * 1. {@link NetworkManager} & {@link TrysteroAdapter} (Transport)
 * 2. {@link SyncOrchestrator} (Protocol)
 * 
 * NOTE: Root doc sync and note-level sync have been migrated to SyncOrchestrator.
 * This class now only handles legacy Presence and Discovery Probes.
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

    /** Trystero action to send presence/cursor data. */
    private sendPresence: any;
    /** Trystero action to broadcast a file discovery probe. */
    private sendProbe: any;
    /** Trystero action to respond to a file discovery probe. */
    private sendProbeRes: any;

    /** List of unsubscription functions to call during destruction. */
    private unsubs: (() => void)[] = [];
    /** Guard to ensure Trystero actions are only initialized once. */
    private actionsInitialized = false;
    /** Cache of the last sent local presence to prevent broadcast storms. */
    private lastSentPresence: string | null = null;

    /**
     * Creates an instance of LoroProvider.
     * @param core The Loro document core to synchronize.
     * @param room The Trystero room instance.
     * @param ephemeral The EphemeralStore for presence data.
     * @param options Configuration options.
     */
    constructor(
        public core: ILoroCore,
        public room: any, // Trystero room
        public ephemeral: EphemeralStore,
        public options: LoroProviderOptions
    ) {
        this.setupActions();
        this.setupSync();
        this.setupPresence();
    }

    /** Helper for accessing the underlying Loro document. */
    public get doc(): LoroDoc {
        return this.core.doc;
    }

    private handlePresence(data: any, peerId: string) {
        if (this.isDestroyed) return;

        let name = data.name;
        if (!name || name === 'Unknown Peer') {
            const persistentMap = this.doc.getMap('peer-metadata');
            const storedName = persistentMap.get(data.id || peerId);
            if (storedName && typeof storedName === 'string') {
                name = storedName;
            }
        }

        const peerInfo: PeerInfo = {
            id: data.id || peerId,
            peerId: peerId,
            name: name || 'Unknown Peer',
            ip: data.ip,
            isHost: data.isHost,
            port: data.port,
            source: this.options.source,
            lastSeen: Date.now(),
            color: data.color
        };

        this.peers.set(peerId, peerInfo);

        const peerIdStr = data.id || peerId;
        this.ephemeral.set(peerIdStr, data);

        this.onPeerUpdateCallbacks.forEach(cb => cb());
    }

    /**
     * Initializes Trystero actions and sets up listeners for remote messages.
     * This now only handles legacy presence and discovery probes.
     */
    private setupActions() {
        if (this.actionsInitialized) return;
        this.actionsInitialized = true;

        // Initialize all actions once to prevent listener leaks and state issues
        const [sendProbe, getProbe] = this.room.makeAction('f-probe');
        const [sendProbeRes, getProbeRes] = this.room.makeAction('f-probe-res');
        const [sendPresence, getPresence] = this.room.makeAction('presence');

        this.sendProbe = (hash: string) => {
            sendProbe(encode(hash));
        };
        this.sendProbeRes = (payload: any, peerId: string) => {
            sendProbeRes(encode(payload), peerId);
        };
        this.sendPresence = (payload: any, peerId?: string) => {
            sendPresence(encode(payload), peerId);
        };

        // --- Register Listeners ---
        
        getPresence((data: any, peerId: string) => {
            try { this.handlePresence(decode(data), peerId); } catch(e) { logger.error('Loro: Presence decode fail', e); }
        });

        getProbe((data: any, peerId: string) => {
            if (this.isDestroyed || !this.onProbeCallback) return;
            try {
                const hash = decode(data) as string;
                this.onProbeCallback(hash, peerId);
            } catch (e) {
                logger.error('[LoroProvider] Failed to decode Probe', e);
            }
        });
        getProbeRes((data: any, peerId: string) => {
            if (this.isDestroyed || !this.onProbeResCallback) return;
            try {
                const payload = decode(data) as any;
                // Unpack the object { hash, loroId } into the expected callback signature (hash, loroId)
                if (payload && typeof payload === 'object' && payload.hash) {
                    this.onProbeResCallback(payload.hash, payload.loroId);
                } else {
                    // Fallback for older peers sending raw strings
                    this.onProbeResCallback(payload, peerId);
                }
            } catch (e) {
                logger.error('[LoroProvider] Failed to decode Probe Response', e);
            }
        });
    }

    /**
     * Sets up the synchronization logic for the main Loro document.
     * Note: Handshake and document subscriptions have been migrated to SyncOrchestrator.
     * We keep the peer join/leave listeners here for legacy peer list management.
     */
    private setupSync() {
        /**
         * Peer Join Listener.
         */
        this.room.onPeerJoin(async (peerId: string) => {
            if (this.isDestroyed) return;
            this.log(`Incoming Peer Join: ${peerId}. Preparing legacy presence handshake...`);

            try {
                // Send Presence to the joining peer immediately so they see our name
                const myPresence = this.ephemeral.get(this.doc.peerIdStr) as Record<string, any>;
                if (myPresence) {
                    this.sendPresence({
                        id: this.doc.peerIdStr,
                        ...myPresence
                    }, peerId);
                } else {
                    this.log(`[Handshake] Local presence missing from ephemeral store, sending fallback info to ${peerId}`);
                    this.sendPresence({
                        id: this.doc.peerIdStr,
                        name: this.options.deviceName || 'Unknown Device'
                    }, peerId);
                }
            } catch (e) {
                logger.error(`[LoroProvider] Presence handshake failed for ${peerId}`, e);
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
                this.onPeerUpdateCallbacks.forEach(cb => cb());
            }
        });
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
            const myId = this.doc.peerIdStr;
            const myPresence = this.ephemeral.get(myId) as Record<string, any>;
            if (myPresence) {
                // Deduplicate broadcasts to prevent presence ping-pong loops
                const presenceStr = JSON.stringify(myPresence);
                if (presenceStr === this.lastSentPresence) return;
                this.lastSentPresence = presenceStr;

                this.sendPresence({
                    id: myId,
                    ...myPresence
                });
            }
        });
        this.unsubs.push(unsub);

        // Initial broadcast
        const myPresence = this.ephemeral.get(this.doc.peerIdStr) as Record<string, any>;
        if (myPresence) {
            this.lastSentPresence = JSON.stringify(myPresence);
            this.sendPresence({
                id: this.doc.peerIdStr,
                ...myPresence
            });
        }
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

    // --- Note Sync Multiplexing (LEGACY/DEPRECATED) ---

    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public setNoteSyncCallbacks(onUpdate: any, onPush?: any) {}
    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public setNoteRequestCallback(cb: any) {}
    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public setNoteResetCallback(cb: any) {}
    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public setNoteVVRequestCallback(cb: any) {}
    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public setNoteVVResponseCallback(cb: any) {}
    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public broadcastNoteUpdate(nodeId: string, update: Uint8Array) {}
    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public broadcastNotePush(batches: any) {}
    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public sendNoteResetTo(nodeId: string, resetHash: string, snapshot: Uint8Array, targetPeerId: string) {}
    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public broadcast(data: Uint8Array) {}
    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public sendNoteRequest(nodeId: string, peerId: string) {}
    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public sendNoteSnapshot(payload: any, peerId?: string) {}
    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public sendNoteVVReq(nodeId: string, vv: Uint8Array, peerId: string) {}
    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public sendNoteVVRes(nodeId: string, update: Uint8Array, peerId: string) {}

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
     * Internal debug logger, only outputs if enableDebugLogs is set.
     */
    private log(msg: string) {
        if (this.options.enableDebugLogs) {
            logger.debug(`[LoroProvider] ${msg}`);
        }
    }
}
