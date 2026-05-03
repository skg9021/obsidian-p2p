import { INetworkAdapter, SyncMessage, ConnectionStatus } from '../../core/interfaces';
import { P2PSettings } from '../../settings';
import { logger } from '../../utils/logger';
import { encode, decode } from '@msgpack/msgpack';

/**
 * TrysteroAdapter: A generic wrapper for any Trystero-based transport strategy.
 * 
 * It implements INetworkAdapter by acting as a bridge between the plugin's
 * multiplexed SyncMessage protocol and Trystero's WebRTC channels.
 * 
 * This adapter is "dumb" regarding the content of the messages; it simply 
 * provides a pipe for SyncMessage envelopes to be broadcast or sent to specific peers.
 */
export class TrysteroAdapter implements INetworkAdapter {
    private room: any | null = null;
    private status: ConnectionStatus = 'disconnected';
    
    private syncAction: any = null;
    private sendSync: any = null;
    private onSync: any = null;

    private messageListeners: Array<(msg: SyncMessage, peerId: string) => void> = [];
    private peerJoinListeners: Array<(peerId: string) => void> = [];
    private peerLeaveListeners: Array<(peerId: string) => void> = [];

    /**
     * Creates a new TrysteroAdapter.
     * @param id Unique identifier for this adapter instance (e.g., 'webrtc', 'mqtt').
     * @param joinRoom A Trystero joinRoom function (e.g. from trystero/torrent or trystero/mqtt).
     */
    constructor(
        public readonly id: string,
        private joinRoom: (config: any, roomName: string) => any
    ) {}

    /**
     * Initializes the Trystero room and sets up peer discovery listeners.
     * 
     * It also registers the primary 'sync' action channel using Trystero's `makeAction`.
     * This channel is used to multiplex all SyncMessage types (manifests, updates, snapshots)
     * over a single binary stream, ensuring compatibility with future transport adapters
     * that might not support Trystero's native sub-channel system.
     * 
     * @param roomName The unique room identifier to join.
     * @param settings User settings containing credentials and transport config.
     */
    async connect(roomName: string, settings: P2PSettings): Promise<void> {
        if (this.room) return;

        logger.info(`[TrysteroAdapter:${this.id}] Connecting to room: ${roomName}`);
        this.status = 'connecting';

        try {
            // Configuration is strategy-specific, but appId is standard
            const config: any = { 
                appId: 'obsidian-p2p-sync',
                password: settings.secretKey,
                settings // Some strategies (like local) need the full settings
            };
            this.room = this.joinRoom(config, roomName);

            // Initialize the multiplexed sync channel
            // We only use ONE Trystero action ('sync') for all protocol messages.
            [this.sendSync, this.onSync] = this.room.makeAction('sync');
            
            this.onSync((data: Uint8Array, peerId: string) => {
                try {
                    // All messages are binary encoded using MessagePack for efficiency
                    const msg = decode(data) as SyncMessage;
                    logger.debug(`[TrysteroAdapter:${this.id}] Message RECEIVED from ${peerId}: ${msg.type}`);
                    this.messageListeners.forEach(cb => cb(msg, peerId));
                } catch (err) {
                    logger.error(`[TrysteroAdapter:${this.id}] Failed to decode incoming message from ${peerId}`, err);
                }
            });

            this.room.onPeerJoin((peerId: string) => {
                logger.info(`[TrysteroAdapter:${this.id}] Peer joined: ${peerId}`);
                this.peerJoinListeners.forEach(cb => cb(peerId));
            });

            this.room.onPeerLeave((peerId: string) => {
                logger.info(`[TrysteroAdapter:${this.id}] Peer left: ${peerId}`);
                this.peerLeaveListeners.forEach(cb => cb(peerId));
            });

            this.status = 'connected';
        } catch (error) {
            this.status = 'error';
            logger.error(`[TrysteroAdapter:${this.id}] Connection failed`, error);
            throw error;
        }
    }

    /**
     * Leaves the Trystero room and resets the adapter state.
     */
    async disconnect(): Promise<void> {
        if (this.room) {
            logger.info(`[TrysteroAdapter:${this.id}] Disconnecting`);
            this.room.leave();
            this.room = null;
            this.sendSync = null;
            this.onSync = null;
            this.status = 'disconnected';
        }
    }

    /**
     * Broadcasts a SyncMessage to all peers in the room.
     * 
     * Every message is binary encoded using MessagePack and wrapped in 
     * the multiplexed 'sync' channel before transmission.
     * 
     * @param msg The conformant protocol message to broadcast.
     */
    broadcast(msg: SyncMessage): void {
        if (!this.sendSync) {
            logger.warn(`[TrysteroAdapter:${this.id}] Attempted to broadcast while disconnected`);
            return;
        }
        try {
            const encoded = encode(msg);
            this.sendSync(encoded);
        } catch (err) {
            logger.error(`[TrysteroAdapter:${this.id}] Failed to encode broadcast message`, err);
        }
    }

    /**
     * Sends a SyncMessage to a specific peer in the room.
     * 
     * Every message is binary encoded using MessagePack and wrapped in 
     * the multiplexed 'sync' channel before transmission.
     * 
     * @param msg The conformant protocol message to send.
     * @param peerId The target Trystero peer ID.
     */
    send(msg: SyncMessage, peerId: string): void {
        if (!this.sendSync) {
            logger.warn(`[TrysteroAdapter:${this.id}] Attempted to send while disconnected`);
            return;
        }
        try {
            const encoded = encode(msg);
            this.sendSync(encoded, peerId);
        } catch (err) {
            logger.error(`[TrysteroAdapter:${this.id}] Failed to encode message for peer ${peerId}`, err);
        }
    }

    /**
     * Registers a callback for incoming SyncMessages.
     * @param cb Callback triggered when a message is received.
     */
    onMessage(cb: (msg: SyncMessage, peerId: string) => void): void {
        this.messageListeners.push(cb);
    }

    /**
     * Registers a callback for peer discovery.
     * @param cb Callback triggered when a new peer joins.
     */
    onPeerJoin(cb: (peerId: string) => void): void {
        this.peerJoinListeners.push(cb);
    }

    /**
     * Registers a callback for peer disconnection.
     * @param cb Callback triggered when a peer leaves.
     */
    onPeerLeave(cb: (peerId: string) => void): void {
        this.peerLeaveListeners.push(cb);
    }

    /**
     * Returns the list of peer IDs currently in the room.
     */
    getPeers(): string[] {
        return this.room ? this.room.getPeers() : [];
    }

    /**
     * Returns the underlying Trystero room instance.
     * Useful for services that need to register custom actions outside the core sync channel.
     */
    getRoom(): any | null {
        return this.room;
    }

    /**
     * Returns the current connection status (disconnected, connecting, connected, error).
     */
    getStatus(): ConnectionStatus {
        return this.status;
    }

    /**
     * Disconnects and clears all registered listeners.
     */
    destroy(): void {
        this.disconnect();
        this.messageListeners = [];
        this.peerJoinListeners = [];
        this.peerLeaveListeners = [];
    }
}
