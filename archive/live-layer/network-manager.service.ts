import { INetworkManager, INetworkAdapter, SyncMessage, P2PSettings } from '../interfaces';
import { logger } from '../../utils/logger';

/**
 * NetworkManager: Aggregates multiple network adapters and multiplexes outgoing
 * messages while demultiplexing incoming ones.
 * 
 * It acts as the primary entry point for all P2P communication, ensuring that
 * protocol-level logic (like SyncOrchestrator) doesn't need to know about
 * individual transport strategies (WebRTC, MQTT, etc.).
 * 
 * ```mermaid
 * graph TD
 *     SyncOrchestrator -->|broadcast/send| NetworkManager
 *     NetworkManager -->|onMessage/onPeerJoin| SyncOrchestrator
 *     NetworkManager -->|multiplex| AdapterA[TrysteroAdapter:WebRTC]
 *     NetworkManager -->|multiplex| AdapterB[TrysteroAdapter:MQTT]
 *     NetworkManager -->|multiplex| AdapterC[TrysteroAdapter:Local]
 *     AdapterA -->|demultiplex| NetworkManager
 *     AdapterB -->|demultiplex| NetworkManager
 *     AdapterC -->|demultiplex| NetworkManager
 * ```
 */
export class NetworkManager implements INetworkManager {
    /** Registered transport adapters (WebRTC, MQTT, etc.). */
    private adapters: INetworkAdapter[] = [];
    /** Listeners for incoming multiplexed messages. */
    private messageListeners: Array<(msg: SyncMessage, peerId: string, adapterId: string) => void> = [];
    /** Listeners for peer discovery events. */
    private peerJoinListeners: Array<(peerId: string, adapterId: string) => void> = [];
    /** Listeners for peer disconnection events. */
    private peerLeaveListeners: Array<(peerId: string, adapterId: string) => void> = [];

    constructor() {}

    /**
     * Registers a network adapter and hooks into its event emitters.
     * All events from the adapter will be aggregated and bubbled up via the manager's listeners.
     * @param adapter The INetworkAdapter implementation to register.
     */
    registerAdapter(adapter: INetworkAdapter): void {
        this.adapters.push(adapter);
        
        adapter.onMessage((msg, peerId) => {
            this.messageListeners.forEach(cb => cb(msg, peerId, adapter.id));
        });

        adapter.onPeerJoin((peerId) => {
            this.peerJoinListeners.forEach(cb => cb(peerId, adapter.id));
        });

        adapter.onPeerLeave((peerId) => {
            this.peerLeaveListeners.forEach(cb => cb(peerId, adapter.id));
        });

        logger.info(`[NetworkManager] Registered adapter: ${adapter.id}`);
    }

    /**
     * Returns all registered adapters.
     * Useful for debugging or inspecting the current network stack.
     */
    getAdapters(): INetworkAdapter[] {
        return this.adapters;
    }

    /**
     * Returns a specific network adapter by its unique identifier.
     * @param id The adapter identifier (e.g. 'local', 'mqtt', 'webrtc').
     */
    getAdapter(id: string): INetworkAdapter | undefined {
        return this.adapters.find(a => a.id === id);
    }

    /**
     * Connects all registered adapters to the specified room.
     * This is typically called during the plugin's boot sequence.
     * @param roomName The unique identifier for the P2P session.
     * @param settings Plugin settings containing transport-specific configuration.
     */
    async connectAll(roomName: string, settings: P2PSettings): Promise<void> {
        logger.info(`[NetworkManager] Connecting all adapters to room: ${roomName}`);
        await Promise.all(this.adapters.map(a => a.connect(roomName, settings)));
    }

    /**
     * Disconnects all registered adapters.
     * Stops all active transport processes.
     */
    disconnectAll(): void {
        logger.info(`[NetworkManager] Disconnecting all adapters`);
        this.adapters.forEach(a => a.disconnect());
    }

    /**
     * Broadcasts a message across all active adapters.
     * This ensures the message reaches all peers regardless of which transport they are using.
     * @param msg The SyncMessage to broadcast.
     */
    broadcast(msg: SyncMessage): void {
        [...this.adapters].forEach(a => {
            if (a && a.getStatus() === 'connected') {
                a.broadcast(msg);
            }
        });
    }

    /**
     * Sends a message to a specific peer.
     * @param msg The SyncMessage to send.
     * @param peerId The target peer's identifier.
     * @param adapterId Optional specific adapter to use. If omitted, it sends to all adapters that see this peer.
     */
    send(msg: SyncMessage, peerId: string, adapterId?: string): void {
        if (adapterId) {
            const adapter = this.adapters.find(a => a && a.id === adapterId);
            if (adapter && adapter.getStatus() === 'connected') {
                adapter.send(msg, peerId);
            } else if (adapter) {
                logger.debug(`[NetworkManager] Skipping send to adapter ${adapterId} (status: ${adapter.getStatus()})`);
            } else {
                logger.warn(`[NetworkManager] Adapter not found: ${adapterId}`);
            }
        } else {
            // Fallback: send to all adapters that currently see this peer
            [...this.adapters].forEach(a => {
                if (!a || a.getStatus() !== 'connected') return;
                
                const peers = a.getPeers();
                if (Array.isArray(peers) && peers.includes(peerId)) {
                    a.send(msg, peerId);
                }
            });
        }
    }

    /**
     * Registers a callback for incoming messages from any adapter.
     * @param cb Callback receiving (message, peerId, originatingAdapterId).
     */
    onMessage(cb: (msg: SyncMessage, peerId: string, adapterId: string) => void): void {
        this.messageListeners.push(cb);
    }

    /**
     * Registers a callback for peer join events from any adapter.
     * @param cb Callback receiving (peerId, adapterId).
     */
    onPeerJoin(cb: (peerId: string, adapterId: string) => void): void {
        this.peerJoinListeners.push(cb);
    }

    /**
     * Registers a callback for peer leave events from any adapter.
     * @param cb Callback receiving (peerId, adapterId).
     */
    onPeerLeave(cb: (peerId: string, adapterId: string) => void): void {
        this.peerLeaveListeners.push(cb);
    }

    /**
     * Returns a flat list of all peers across all adapters.
     * If a peer is seen on multiple adapters, they will appear multiple times with different adapterIds.
     */
    getPeers(): Array<{ peerId: string; adapterId: string }> {
        const allPeers: Array<{ peerId: string; adapterId: string }> = [];
        [...this.adapters].forEach(a => {
            if (!a || a.getStatus() !== 'connected') return;
            
            try {
                const peers = a.getPeers();
                if (Array.isArray(peers)) {
                    peers.forEach(p => {
                        allPeers.push({ peerId: p, adapterId: a.id });
                    });
                } else {
                    logger.warn(`[NetworkManager] Adapter ${a.id} returned non-array for getPeers()`);
                }
            } catch (err) {
                logger.error(`[NetworkManager] Failed to get peers from adapter ${a.id}`, err);
            }
        });
        return allPeers;
    }

    /**
     * Destroys all adapters and clears all internal event listeners.
     */
    destroy(): void {
        this.adapters.forEach(a => a.destroy());
        this.adapters = [];
        this.messageListeners = [];
        this.peerJoinListeners = [];
        this.peerLeaveListeners = [];
    }
}
