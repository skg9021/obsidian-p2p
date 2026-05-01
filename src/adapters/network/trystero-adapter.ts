import { INetworkAdapter, SyncMessage, ConnectionStatus } from '../../core/interfaces';
import { P2PSettings } from '../../settings';
import { logger } from '../../utils/logger';

/**
 * TrysteroAdapter: A generic wrapper for any Trystero-based transport strategy.
 * 
 * It implements INetworkAdapter by acting as a bridge between the plugin's
 * multiplexed SyncMessage protocol and Trystero's WebRTC channels.
 */
export class TrysteroAdapter implements INetworkAdapter {
    private room: any | null = null;
    private status: ConnectionStatus = 'disconnected';
    
    private messageListeners: Array<(msg: SyncMessage, peerId: string) => void> = [];
    private peerJoinListeners: Array<(peerId: string) => void> = [];
    private peerLeaveListeners: Array<(peerId: string) => void> = [];

    /**
     * @param id Unique identifier for this adapter instance (e.g., 'webrtc', 'mqtt').
     * @param joinRoom A Trystero joinRoom function (e.g. from trystero/torrent or trystero/mqtt).
     */
    constructor(
        public readonly id: string,
        private joinRoom: (config: any, roomName: string) => any
    ) {}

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

    async disconnect(): Promise<void> {
        if (this.room) {
            logger.info(`[TrysteroAdapter:${this.id}] Disconnecting`);
            this.room.leave();
            this.room = null;
            this.status = 'disconnected';
        }
    }

    broadcast(msg: SyncMessage): void {
        // To be implemented in next slice
    }

    send(msg: SyncMessage, peerId: string): void {
        // To be implemented in next slice
    }

    onMessage(cb: (msg: SyncMessage, peerId: string) => void): void {
        this.messageListeners.push(cb);
    }

    onPeerJoin(cb: (peerId: string) => void): void {
        this.peerJoinListeners.push(cb);
    }

    onPeerLeave(cb: (peerId: string) => void): void {
        this.peerLeaveListeners.push(cb);
    }

    getPeers(): string[] {
        return this.room ? this.room.getPeers() : [];
    }

    getStatus(): ConnectionStatus {
        return this.status;
    }

    destroy(): void {
        this.disconnect();
        this.messageListeners = [];
        this.peerJoinListeners = [];
        this.peerLeaveListeners = [];
    }
}
