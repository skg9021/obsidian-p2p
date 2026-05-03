import { LoroDoc, EphemeralStore } from 'loro-crdt';
import { PeerInfo, ConnectionStatus } from './p2p-types';
import { ILoroCore, INetworkManager } from '../interfaces';

export type StrategyId = 'mqtt' | 'local' | string;

export interface ConnectionStrategy {
    id: StrategyId;
    name: string; // Human readable name
    provider?: any; // The underlying provider instance (e.g. LoroProvider)

    /**
     * Initialize the strategy with the Loro document, ephemeral store and network manager.
     */
    initialize(core: ILoroCore, ephemeral: EphemeralStore, networkManager: INetworkManager): void;

    /**
     * Connect to the signaling server/room.
     * @param roomName Base room name
     * @param settings The full P2P settings object.
     */
    connect(roomName: string, settings: any): Promise<void>;

    /**
     * Disconnect from the room/signaling.
     */
    disconnect(): void;

    /**
     * Permanent teardown of the strategy.
     */
    destroy(): void;

    // Status
    isConnected(): boolean;
    getSignalingStatus(): import('./p2p-types').SignalingStatus;

    /**
     * Get list of peers currently visible to this strategy.
     */
    getPeers(): PeerInfo[];

    // Events
    /**
     * Subscribe to peer updates specific to this strategy.
     */
    onPeerUpdate(callback: (peers: PeerInfo[]) => void): void;

    /**
     * Subscribe to status changes specific to this strategy.
     */
    onStatusChanged(callback: (status: ConnectionStatus) => void): void;

    /**
     * Subscribe to signaling status changes specific to this strategy.
     */
    onSignalingStatusChanged(callback: (status: import('./p2p-types').SignalingStatus) => void): void;

    /**
     * Returns the underlying provider instance (e.g. LoroProvider).
     */
    getUnderlyingProvider(): any;
}
