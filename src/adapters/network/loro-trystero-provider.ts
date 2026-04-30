import { LoroDoc, EphemeralStore, LoroEventBatch, encodeFrontiers, decodeFrontiers, decodeImportBlobMeta } from 'loro-crdt';
import { encode, decode } from '@msgpack/msgpack';
import { logger } from '../../core/engine/logger.service';
import { PeerInfo, ConnectionStatus, NoteUpdatePayload, NoteResetPayload } from '../../core/interfaces/p2p-types';
import { ILoroCore, NoteLocalMeta } from '../../core/interfaces';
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
    /** Human readable device name to use as a fallback */
    deviceName?: string;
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
    public sendNoteSnapshot!: (nodeId: string, snapshot: Uint8Array, peerId: string) => void;
    /** Trystero action to send note manifest on peer join. */
    private sendNoteManifest: any;
    /** Trystero action to send a canonical snapshot reset for frontier convergence. */
    private sendNoteReset: any;
    /** Trystero action to request a VersionVector-based delta (fallback). */
    private sendVVReq: any;
    /** Trystero action to send a VersionVector-based delta (fallback response). */
    private sendVVRes: any;
    /** Trystero action to request a note-specific VersionVector-based delta. */
    public sendNoteVVReq!: (nodeId: string, vv: Uint8Array, peerId: string) => void;
    /** Trystero action to respond with a note-specific VersionVector-based delta (fallback response). */
    public sendNoteVVRes!: (nodeId: string, update: Uint8Array, peerId: string) => void;
    /** Trystero action to send a batch of note updates (Real-time Push). */
    private sendNotePush: any;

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
    /** Registered callback for real-time pushed batches. */
    private onNotePushCallback: ((batches: Array<{nodeId: string, update: Uint8Array}>) => void) | null = null;
    /** Callback for when a remote peer requests a missing note snapshot. */
    private onNoteRequestCallback: ((nodeId: string, peerId: string) => void) | null = null;
    /** Callback for when a remote manifest is received. */
    private onNoteManifestCallback: ((manifest: Record<string, NoteLocalMeta>, peerId: string) => void) | null = null;
    /** Callback for when a remote note reset is received. */
    private onNoteResetCallback: ((nodeId: string, resetHash: string, snapshot: Uint8Array) => void) | null = null;
    /** Callback for when a remote note VV request is received. */
    private onNoteVVRequestCallback: ((nodeId: string, vv: Uint8Array, peerId: string) => void) | null = null;
    /** Callback for when a remote note VV response is received. */
    private onNoteVVResponseCallback: ((nodeId: string, vv: Uint8Array, peerId: string) => void) | null = null;

    /** Running statistics for network throughput logging. */
    private logStats = { updates: 0, bytes: 0 };
    /** Last timestamp statistics were logged. */
    private lastLogTime = 0;

    /** Map of peer IDs to active handshake timeout handles. */
    private handshakeWatchdogs: Map<string, any> = new Map();

    private startHandshakeWatchdog(peerId: string) {
        if (this.handshakeWatchdogs.has(peerId)) {
            clearTimeout(this.handshakeWatchdogs.get(peerId));
        }
        
        const timeout = setTimeout(() => {
            this.log(`Handshake watchdog triggered for ${peerId} (10s timeout). Falling back to VV sync...`);
            this.triggerVVFallback(peerId);
        }, 10000);
        
        this.handshakeWatchdogs.set(peerId, timeout);
    }

    private stopHandshakeWatchdog(peerId: string) {
        const timeout = this.handshakeWatchdogs.get(peerId);
        if (timeout) {
            clearTimeout(timeout);
            this.handshakeWatchdogs.delete(peerId);
            this.log(`Handshake finalized for ${peerId}, watchdog cleared.`);
        }
    }

    private triggerVVFallback(peerId: string) {
        if (this.isDestroyed) return;
        try {
            this.log(`Initiating VV Fallback Request to ${peerId}`);
            const myVV = this.doc.version().encode();
            this.sendVVReq(myVV, peerId);
        } catch (e) {
            logger.error(`[LoroProvider] Failed to trigger VV fallback for ${peerId}`, e);
        }
    }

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

    private handleUpdate(data: any, peerId: string) {
        if (this.isDestroyed) return;
        try {
            const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
            this.core.importUpdate(bytes);
            this.log(`[loro-upd] RECEIVED from ${peerId}: ${JSON.stringify(this.summarizeLoroUpdate(bytes))}`);
            this.throttledLog(bytes.byteLength);
            this.debouncedNotifySyncComplete();
        } catch (err) {
            logger.error(`[LoroProvider] Import error from ${peerId}. Triggering PANIC.`, err);
            this.sendPanic({}, peerId);
        }
    }

    private handleSnapshot(data: any, peerId: string) {
        if (this.isDestroyed) return;
        try {
            const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
            this.core.importSnapshot(bytes);
            this.log(`[loro-snap] RECEIVED from ${peerId}: ${JSON.stringify(this.summarizeLoroUpdate(bytes))}`);
            this.notifySyncComplete();
        } catch (err) {
            logger.error(`[LoroProvider] Snapshot import failed from ${peerId}`, err);
        }
    }

    private handleHandshake(receivedFrontierBytes: any, peerId: string) {
        if (this.isDestroyed) return;
        this.log(`Handshake received from ${peerId}`);
        
        try {
            const bytes = new Uint8Array(receivedFrontierBytes);
            const frontiers = decodeFrontiers(bytes);
            
            if (this.options.enableDebugLogs) {
                logger.debug(`[LoroProvider] Handshake Detail from ${peerId}:`, {
                    receivedFrontiers: frontiers.map(f => `${f.counter}@${f.peer}`),
                    myPeerId: this.doc.peerIdStr,
                    myFrontiers: this.doc.frontiers().map(f => `${f.counter}@${f.peer}`)
                });
            }

            const vv = this.doc.frontiersToVV(frontiers);
            this.peerFrontiers.set(peerId, vv as any);

            const deltaBuffer = this.doc.export({ mode: 'update', from: vv as any });

            if (deltaBuffer.byteLength > 0) {
                this.log(`Sending catch-up delta to ${peerId} (${deltaBuffer.byteLength} bytes)`);
                this.sendUpdate(deltaBuffer, peerId);
            } else {
                this.log(`Peer ${peerId} is already up to date or ahead.`);
            }

            // Handshake successful, clear watchdog
            this.stopHandshakeWatchdog(peerId);
            this.notifySyncComplete();
        } catch (e) {
            logger.error(`[LoroProvider] Handshake processing failed for ${peerId}. Falling back to VV.`, e);
            this.triggerVVFallback(peerId);
        }
    }

    private async handleVVRes(receivedBytes: any, peerId: string) {
        if (this.isDestroyed) return;
        this.log(`Received VV Response Fallback from ${peerId}. Exporting final delta...`);
        
        try {
            const bytes = new Uint8Array(receivedBytes);
            const loroWasm = await import('loro-crdt') as any;
            const remoteVV = loroWasm.VersionVector.decode(bytes);
            
            const deltaBuffer = this.doc.export({ mode: 'update', from: remoteVV as any });
            if (deltaBuffer.byteLength > 0) {
                this.sendUpdate(deltaBuffer, peerId);
            }
            
            // Fallback sync finalized, clear watchdog
            this.stopHandshakeWatchdog(peerId);
            this.notifySyncComplete();
        } catch (e) {
            logger.error(`[LoroProvider] handleVVRes calculation failed for ${peerId}`, e);
        }
    }

    private handlePanic(_: any, peerId: string) {
        if (this.isDestroyed) return;
        this.log(`PANIC received from ${peerId}. Sending full snapshot.`);
        this.sendSnapshot(this.doc.export({ mode: 'snapshot' }), peerId);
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

    private handleNoteUpdate(data: Uint8Array, peerId: string) {
        if (this.isDestroyed || !this.onNoteUpdateCallback) return;
        try {
            const payload = decode(data) as any;
            if (this.options.enableDebugLogs) {
                logger.debug(`[LoroProvider] [n-upd] RECEIVED from ${peerId}:`, {
                    nodeId: payload.nodeId,
                    content: this.summarizeLoroUpdate(payload.update)
                });
            }
            this.onNoteUpdateCallback(payload.nodeId, payload.update);
        } catch (e) {
            logger.error(`[LoroProvider] handleNoteUpdate failed for ${peerId}`, e);
        }
    }

    private handleNotePush(data: Uint8Array, peerId: string) {
        if (this.isDestroyed || !this.onNotePushCallback) return;
        try {
            const batches = decode(data) as Array<{nodeId: string, update: Uint8Array}>;
            if (this.options.enableDebugLogs) {
                logger.debug(`[LoroProvider] [n-push] RECEIVED from ${peerId}:`, {
                    count: batches.length,
                    notes: batches.map(b => b.nodeId)
                });
            }
            this.onNotePushCallback(batches);
        } catch (e) {
            logger.error(`[LoroProvider] handleNotePush failed for ${peerId}`, e);
        }
    }

    private handleNoteRequest(nodeId: string, peerId: string) {
        if (this.isDestroyed || !this.onNoteRequestCallback) return;
        this.onNoteRequestCallback(nodeId, peerId);
    }

    private handleNoteSnapshot(data: Uint8Array, peerId: string) {
        if (this.isDestroyed || !this.onNoteUpdateCallback) return;
        try {
            const payload = decode(data) as any;
            if (this.options.enableDebugLogs) {
                logger.debug(`[LoroProvider] [n-snap] RECEIVED from ${peerId}:`, {
                    nodeId: payload.nodeId,
                    content: this.summarizeLoroUpdate(payload.snapshot)
                });
            }
            this.onNoteUpdateCallback(payload.nodeId, payload.snapshot);
        } catch (e) {
            logger.error(`[LoroProvider] handleNoteSnapshot failed for ${peerId}`, e);
        }
    }

    private handleNoteManifest(data: Uint8Array, peerId: string) {
        if (this.isDestroyed || !this.onNoteManifestCallback) return;
        try {
            const payload = decode(data) as any;
            const entries = payload?.entries || payload;
            if (!Array.isArray(entries)) {
                logger.warn(`[LoroProvider] Invalid manifest data from ${peerId}`, typeof payload);
                return;
            }
            const manifest: Record<string, NoteLocalMeta> = {};
            for (const entry of entries) {
                manifest[entry.nodeId] = {
                    hash: entry.hash,
                    frontiers: entry.frontiers,
                    lastModified: entry.lastModified || Date.now(),
                };
            }
            this.onNoteManifestCallback(manifest, peerId);
        } catch (e) {
            logger.error(`[LoroProvider] handleNoteManifest failed for ${peerId}`, e);
        }
    }

    private handleNoteReset(data: Uint8Array, peerId: string) {
        if (this.isDestroyed || !this.onNoteResetCallback) return;
        try {
            const payload = decode(data) as any;
            if (this.options.enableDebugLogs) {
                logger.debug(`[LoroProvider] [n-reset] RECEIVED from ${peerId}:`, {
                    nodeId: payload.nodeId,
                    resetHash: payload.resetHash,
                    content: this.summarizeLoroUpdate(payload.snapshot)
                });
            }
            this.onNoteResetCallback(payload.nodeId, payload.resetHash, payload.snapshot);
        } catch (e) {
            logger.error(`[LoroProvider] handleNoteReset failed for ${peerId}`, e);
        }
    }

    private handleNoteVVRequest(payload: any, peerId: string) {
        if (this.isDestroyed || !this.onNoteVVRequestCallback) return;
        this.onNoteVVRequestCallback(payload.nodeId, payload.vv, peerId);
    }

    private handleNoteVVResponse(payload: any, peerId: string) {
        if (this.isDestroyed || !this.onNoteVVResponseCallback) return;
        this.onNoteVVResponseCallback(payload.nodeId, payload.update, peerId);
        // Also trigger the general update callback so the orchestrator can apply the delta
        if (this.onNoteUpdateCallback) {
            this.onNoteUpdateCallback(payload.nodeId, payload.update);
        }
    }

    private async handleVVReq(receivedBytes: any, peerId: string) {
        if (this.isDestroyed) return;
        this.log(`Received VV Request Fallback from ${peerId}. Calculating delta and responding...`);
        
        try {
            // 1. Send our delta to them based on their Version Vector
            if (receivedBytes) {
                const bytes = new Uint8Array(receivedBytes);
                const loroWasm = await import('loro-crdt') as any;
                const remoteVV = loroWasm.VersionVector.decode(bytes);
                const delta = this.doc.export({ mode: 'update', from: remoteVV });
                if (delta.byteLength > 0) {
                    this.log(`[VV-Req] Sending catch-up delta to ${peerId} (${delta.byteLength} bytes)`);
                    this.sendUpdate(delta, peerId);
                }
            }

            // 2. Send our Version Vector back so they can send us what we're missing
            const myVV = this.doc.version().encode();
            this.sendVVRes(myVV, peerId);
        } catch (e) {
            logger.error(`[LoroProvider] handleVVReq failed for ${peerId}`, e);
            // Fallback: at least send our VV
            const myVV = this.doc.version().encode();
            this.sendVVRes(myVV, peerId);
        }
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
        const [sendNoteVVReq, getNoteVVReq] = this.room.makeAction('n-vv-req');
        const [sendNoteVVRes, getNoteVVRes] = this.room.makeAction('n-vv-res');
        const [sendNotePush, getNotePush] = this.room.makeAction('n-push');

        this.sendUpdate = sendUpdate;
        this.sendSnapshot = sendSnapshot;
        this.sendHandshake = sendHandshake;
        this.sendPanic = (data: any, peerId?: string) => {
            sendPanic(encode(data), peerId);
        };
        this.sendProbe = (hash: string) => {
            sendProbe(encode(hash));
        };
        this.sendProbeRes = (payload: any, peerId: string) => {
            sendProbeRes(encode(payload), peerId);
        };
        this.sendPresence = (payload: any, peerId?: string) => {
            sendPresence(encode(payload), peerId);
        };
        this.sendNoteUpdate = (payload: any, peerId?: string) => {
            if (this.options.enableDebugLogs) {
                logger.debug(`[LoroProvider] [n-upd] SENDING to ${peerId || "all"}:`, {
                    nodeId: payload.nodeId,
                    content: this.summarizeLoroUpdate(payload.update)
                });
            }
            const encoded = encode(payload);
            sendNoteUpdate(encoded, peerId);
        };
        this.sendNotePush = (batches: any, peerId?: string) => {
            if (this.options.enableDebugLogs) {
                logger.debug(`[LoroProvider] [n-push] SENDING to ${peerId || "all"}:`, {
                    count: batches.length,
                    notes: batches.map((b: any) => b.nodeId)
                });
            }
            const encoded = encode(batches);
            sendNotePush(encoded, peerId);
        };
        this.sendNoteRequest = (nodeId: string, peerId: string) => {
            this.log(`Requesting snapshot for note ${nodeId.substring(0, 8)} from ${peerId}`);
            sendNoteRequest(encode(nodeId), peerId);
        };
        this.sendNoteSnapshot = (nodeId: string, snapshot: Uint8Array, peerId: string) => {
            const encoded = encode({ nodeId, snapshot });
            sendNoteSnapshot(encoded, peerId);
        };
        this.sendNoteManifest = (payload: any, peerId?: string) => {
            const encoded = encode(payload);
            sendNoteManifest(encoded, peerId);
        };
        this.sendNoteReset = (payload: any, peerId?: string) => {
            const encoded = encode(payload);
            sendNoteReset(encoded, peerId);
        };
        this.sendVVReq = sendVVReq;
        this.sendVVRes = sendVVRes;
        this.sendNoteVVReq = (nodeId: string, vv: Uint8Array, peerId: string) => {
            sendNoteVVReq(encode({ nodeId, vv }), peerId);
        };
        this.sendNoteVVRes = (nodeId: string, update: Uint8Array, peerId: string) => {
            sendNoteVVRes(encode({ nodeId, update }), peerId);
        };

        // --- Register ALL Listeners immediately ---
        
        getUpdate((data: any, peerId: string) => this.handleUpdate(data, peerId));
        getSnapshot((data: any, peerId: string) => this.handleSnapshot(data, peerId));
        getHandshake((data: any, peerId: string) => this.handleHandshake(data, peerId));
        getPanic((data: any, peerId: string) => {
            try { this.handlePanic(decode(data), peerId); } catch(e) { logger.error('Loro: Panic decode fail', e); }
        });
        getPresence((data: any, peerId: string) => {
            try { this.handlePresence(decode(data), peerId); } catch(e) { logger.error('Loro: Presence decode fail', e); }
        });
        getNoteUpdate((data: any, peerId: string) => this.handleNoteUpdate(data, peerId));
        getNotePush((data: any, peerId: string) => this.handleNotePush(data, peerId));
        getNoteRequest((data: any, peerId: string) => {
            try { this.handleNoteRequest(decode(data) as string, peerId); } catch(e) { logger.error('Loro: NoteReq decode fail', e); }
        });
        getNoteSnapshot((data: any, peerId: string) => this.handleNoteSnapshot(data, peerId));
        getNoteManifest((data: any, peerId: string) => this.handleNoteManifest(data, peerId));
        getNoteReset((data: any, peerId: string) => this.handleNoteReset(data, peerId));
        getVVReq((data: any, peerId: string) => this.handleVVReq(data, peerId));
        getVVRes((data: any, peerId: string) => this.handleVVRes(data, peerId));
        getNoteVVReq((data: any, peerId: string) => {
            try { this.handleNoteVVRequest(decode(data) as any, peerId); } catch(e) { logger.error('Loro: NoteVVReq decode fail', e); }
        });
        getNoteVVRes((data: any, peerId: string) => {
            try { this.handleNoteVVResponse(decode(data) as any, peerId); } catch(e) { logger.error('Loro: NoteVVRes decode fail', e); }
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

            // Start watchdog to ensure sync happens
            this.startHandshakeWatchdog(peerId);

            try {
                // 1. Calculate our current state
                const frontiers = this.doc.frontiers();
                const frontiersArray = encodeFrontiers(frontiers);
                
                // 2. Transmit Handshake
                this.log(`Sending Handshake to ${peerId} (Frontiers: ${frontiersArray.byteLength} bytes)`);
                this.sendHandshake(frontiersArray, peerId);

                // 3. Send Presence to the joining peer immediately so they see our name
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
        onUpdate: (nodeId: string, update: Uint8Array) => void,
        onPush: (batches: Array<{nodeId: string, update: Uint8Array}>) => void
    ) {
        this.onNoteUpdateCallback = onUpdate;
        this.onNotePushCallback = onPush;
    }

    public setNoteRequestCallback(cb: (nodeId: string, peerId: string) => void) {
        this.onNoteRequestCallback = cb;
    }

    /**
     * Registers a callback for incoming note manifests from remote peers.
     * @param cb - Callback receiving the parsed manifest and the sender's peerId.
     */
    public setNoteManifestCallback(
        cb: (manifest: Record<string, NoteLocalMeta>, peerId: string) => void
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

    public setNoteVVRequestCallback(cb: (nodeId: string, vv: Uint8Array, peerId: string) => void) {
        this.onNoteVVRequestCallback = cb;
    }

    public setNoteVVResponseCallback(cb: (nodeId: string, vv: Uint8Array, peerId: string) => void) {
        this.onNoteVVResponseCallback = cb;
    }

    public broadcastNoteUpdate(nodeId: string, update: Uint8Array) {
        if (this.isDestroyed) return;
        this.sendNoteUpdate({ nodeId, update });
    }

    /**
     * Broadcasts a batch of note updates to all peers.
     * @param batches Array of {nodeId, update} pairs.
     */
    public broadcastNotePush(batches: Array<{nodeId: string, update: Uint8Array}>) {
        if (this.isDestroyed || batches.length === 0) return;
        this.sendNotePush(batches);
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
        manifest: Record<string, NoteLocalMeta>,
        targetPeerId?: string
    ) {
        if (this.isDestroyed) return;
        
        const entries = Object.entries(manifest).map(([nodeId, meta]) => ({
            nodeId,
            hash: meta.hash,
            frontiers: meta.frontiers,
            lastModified: meta.lastModified,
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
            snapshot,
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

    private summarizeLoroUpdate(update: Uint8Array): any {
        if (!update || update.length === 0) return { bytes: 0 };
        try {
            const meta = decodeImportBlobMeta(update, false);
            const tempDoc = new LoroDoc();
            tempDoc.import(update);

            const summary: any = {
                mode: meta.mode,
                bytes: update.length
            };

            if (meta.mode.includes('snapshot')) {
                summary.state = tempDoc.toJSON();
                return summary;
            }

            const json = tempDoc.exportJsonUpdates();
            const ops = json.changes.flatMap(c => c.ops.map(op => ({
                container: op.container,
                ...op.content
            })));

            if (ops.length > 0) {
                summary.ops = ops;
            } else {
                // Detailed fallback for empty-looking updates
                summary.empty = true;
                summary.peers = json.peers;
                summary.changeCount = json.changes.length;
                
                // If it's a note update, explicitly check the 'text' root container
                // to see if content exists but just wasn't captured in the JSON delta
                const textContainer = tempDoc.getText('text');
                const textVal = textContainer.toString();
                if (textVal) {
                    summary.textContent = textVal;
                } else {
                    summary.state = tempDoc.toJSON();
                }
            }

            return summary;
        } catch (e) {
            return { bytes: update.length, error: 'Decode failed', msg: (e as any)?.message };
        }
    }
}
