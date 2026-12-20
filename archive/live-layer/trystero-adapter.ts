import { INetworkAdapter, SyncMessage, ConnectionStatus } from '../../core/interfaces';
import { P2PSettings } from '../../settings';
import { logger } from '../../utils/logger';
import { encode, decode } from '@msgpack/msgpack';
import { closeLocalSocket } from './trystero-local-strategy';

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
    /**
     * Helper to verify if the adapter is in a healthy, connected state.
     */
    private isConnected(): boolean {
        return this.status === 'connected' && this.room !== null;
    }

    /**
     * Initializes the Trystero room and sets up peer discovery listeners.
     * @param roomName The unique room identifier to join.
     * @param settings User settings containing credentials and transport config.
     */
    async connect(roomName: string, settings: P2PSettings): Promise<void> {
        // Allow reconnection if in error or disconnected state
        if (this.room && this.status === 'connected') return;

        // If we have a room but in error, clean it up first
        if (this.room) {
            await this.disconnect();
        }

        logger.info(`[TrysteroAdapter:${this.id}] Connecting to room: ${roomName}`);
        this.status = 'connecting';

        try {
            const config: any = { 
                appId: settings.firebaseProjectId || 'obsidian-p2p-sync',
                password: settings.secretKey,
                settings
            };
            this.room = this.joinRoom(config, roomName);

            if (!this.room) {
                throw new Error('joinRoom returned null');
            }

            // Initialize the multiplexed sync channel
            [this.sendSync, this.onSync] = this.room.makeAction('sync');
            
            this.onSync((data: Uint8Array, peerId: string) => {
                try {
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
            this.room = null;
            logger.error(`[TrysteroAdapter:${this.id}] Connection failed`, error);
            throw error;
        }
    }

    /**
     * Leaves the Trystero room and resets the adapter state.
     */
    async disconnect(): Promise<void> {
        const room = this.room;
        this.status = 'disconnected';
        this.room = null;
        this.sendSync = null;
        this.onSync = null;

        if (this.id === 'local') {
            closeLocalSocket();
        }

        if (room) {
            logger.info(`[TrysteroAdapter:${this.id}] Disconnecting`);
            try {
                if (typeof room.leave === 'function') {
                    await room.leave();
                }
            } catch (err) {
                logger.debug(`[TrysteroAdapter:${this.id}] Error during room.leave()`, err);
            }
        }
    }

    /**
     * Broadcasts a SyncMessage to all peers in the room.
     */
    broadcast(msg: SyncMessage): void {
        if (!this.isConnected() || !this.sendSync) {
            logger.debug(`[TrysteroAdapter:${this.id}] Skipping broadcast: adapter not connected`);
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
     */
    send(msg: SyncMessage, peerId: string): void {
        if (!this.isConnected() || !this.sendSync) {
            logger.debug(`[TrysteroAdapter:${this.id}] Skipping send to ${peerId}: adapter not connected`);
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
     */
    onMessage(cb: (msg: SyncMessage, peerId: string) => void): void {
        this.messageListeners.push(cb);
    }

    /**
     * Registers a callback for peer discovery.
     */
    onPeerJoin(cb: (peerId: string) => void): void {
        this.peerJoinListeners.push(cb);
    }

    /**
     * Registers a callback for peer disconnection.
     */
    onPeerLeave(cb: (peerId: string) => void): void {
        this.peerLeaveListeners.push(cb);
    }

    /**
     * Returns the list of peer IDs currently in the room.
     */
    getPeers(): string[] {
        if (!this.isConnected()) return [];
        
        try {
            if (typeof this.room.getPeers !== 'function') {
                logger.warn(`[TrysteroAdapter:${this.id}] room.getPeers is not a function`);
                return [];
            }
            
            const peers = this.room.getPeers();
            if (Array.isArray(peers)) return peers;
            if (peers && typeof peers === 'object') return Object.keys(peers);
            return [];
        } catch (err) {
            logger.error(`[TrysteroAdapter:${this.id}] Failed to get peers, transitioning to error state`, err);
            this.status = 'error';
            return [];
        }
    }

    /**
     * Returns the underlying Trystero room instance.
     */
    getRoom(): any | null {
        return this.room;
    }

    /**
     * Returns the current connection status.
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
