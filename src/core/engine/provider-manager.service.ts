import { ConnectionStrategy, StrategyId } from '../interfaces/connection-strategy.interface';
import { logger } from '../../utils/logger';
import { PeerInfo, ConnectionStatus } from '../interfaces/p2p-types';
import type { EphemeralStore } from 'loro-crdt';
import { debounce, Events } from 'obsidian';
import { IProviderManager, ILoroCore, NoteLocalMeta, INetworkManager } from '../interfaces';

export class ProviderManager implements IProviderManager {
    private strategies: Map<StrategyId, ConnectionStrategy> = new Map();
    private core: ILoroCore | null = null;
    private ephemeral: EphemeralStore | null = null;
    private syncCompleteRegistered: WeakSet<object> = new WeakSet();

    /**
     * Aggregated list of all connected peers from all strategies.
     */
    private aggregatedPeers: PeerInfo[] = [];

    private onPeersUpdatedCallbacks: Set<(peers: PeerInfo[]) => void> = new Set();
    public onPeersUpdated(cb: (peers: PeerInfo[]) => void) {
        this.onPeersUpdatedCallbacks.add(cb);
    }

    /**
     * Map of strategy statuses.
     */
    private strategyStatuses: Map<StrategyId, ConnectionStatus> = new Map();
    private signalingStatuses: Map<StrategyId, import('../interfaces/p2p-types').SignalingStatus> = new Map();

    /**
     * Callback for when the aggregated connection status changes.
     */
    public onAggregatedStatusChanged: (status: ConnectionStatus) => void = () => { };
    public onSignalingStatusChanged: (strategyId: StrategyId, status: import('../interfaces/p2p-types').SignalingStatus) => void = () => { };
    public onSyncComplete: () => void = () => {};
    private currentAggregatedStatus: ConnectionStatus = 'disconnected';

    constructor(private events: Events, private networkManager: INetworkManager) {
        // Listen to the unified peer list from SyncOrchestrator
        this.events.on('loro:peers-updated', (peers: PeerInfo[]) => {
            this.aggregatedPeers = peers;
            this.onPeersUpdatedCallbacks.forEach(cb => cb(this.aggregatedPeers));
        });
    }

    /**
     * Initialize strategies with the Loro document core and network manager.
     */
    public setupLoro(core: ILoroCore, ephemeral: EphemeralStore) {
        this.core = core;
        this.ephemeral = ephemeral;
        this.strategies.forEach(strategy => {
            strategy.initialize(core, ephemeral, this.networkManager);
        });
    }

    registerStrategy(strategy: ConnectionStrategy) {
        if (this.strategies.has(strategy.id)) {
            logger.warn(`[ProviderManager] Strategy ${strategy.id} already registered. Overwriting.`);
            this.strategies.get(strategy.id)?.destroy();
        }
        this.strategies.set(strategy.id, strategy);
        this.strategyStatuses.set(strategy.id, 'disconnected');

        // Listen to status updates from this strategy
        strategy.onStatusChanged((status) => {
            this.strategyStatuses.set(strategy.id, status);
            this.recalculateAggregatedStatus();
        });

        // Listen to signaling status updates
        strategy.onSignalingStatusChanged((status) => {
            this.signalingStatuses.set(strategy.id, status);
            this.onSignalingStatusChanged(strategy.id, status);
        });
    }

    private setupNoteSyncCallbacks(strategy: ConnectionStrategy) {
        // Legacy: Note sync callbacks are now handled by SyncOrchestrator
    }

    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public sendNoteRequest(nodeId: string, peerId: string): void {}

    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public sendNoteSnapshot(nodeId: string, snapshot: Uint8Array, peerId: string): void {}

    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public sendNoteVVReq(nodeId: string, vv: Uint8Array, peerId: string) {}

    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public sendNoteVVRes(nodeId: string, update: Uint8Array, peerId: string) {}

    private findStrategyForPeer(peerId: string): ConnectionStrategy | undefined {
        for (const strategy of this.strategies.values()) {
            if (strategy.getPeers().some(p => p.id === peerId)) {
                return strategy;
            }
        }
        return undefined;
    }

    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public sendNoteReset(nodeId: string, resetHash: string, snapshot: Uint8Array, peerId: string) {}

    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public setNoteVVRequestCallback(cb: (nodeId: string, vv: Uint8Array, peerId: string) => void) {}

    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public setNoteVVResponseCallback(cb: (nodeId: string, update: Uint8Array, peerId: string) => void) {}

    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public setNoteResetCallback(cb: (nodeId: string, resetHash: string, snapshot: Uint8Array, peerId: string) => void) {}

    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public setNoteRequestCallback(cb: (nodeId: string, peerId: string) => void) {}

    getStrategy(id: StrategyId): ConnectionStrategy | undefined {
        return this.strategies.get(id);
    }

    getStrategies(): ConnectionStrategy[] {
        return Array.from(this.strategies.values());
    }

    async connectStrategy(id: StrategyId, roomName: string, settings?: any) {
        const strategy = this.strategies.get(id);
        if (!strategy) {
            logger.warn(`[ProviderManager] Cannot connect: Strategy ${id} not found.`);
            return;
        }
        logger.info(`[ProviderManager] Connecting strategy ${id} to room ${roomName}`);
        await strategy.connect(roomName, settings);
    }

    async connectAll(roomName: string, settings: any) {
        for (const strategy of this.strategies.values()) {
            try {
                await strategy.connect(roomName, settings);
            } catch (e) {
                logger.error(`[ProviderManager] Failed to connect strategy ${strategy.id}`, e);
            }
        }
    }

    disconnectStrategy(id: StrategyId) {
        const strategy = this.strategies.get(id);
        if (strategy) {
            strategy.disconnect();
        }
    }

    disconnectAll() {
        this.strategies.forEach(strategy => strategy.disconnect());
    }

    /** @deprecated Root doc sync migrated to SyncOrchestrator. */
    public broadcast(data: Uint8Array) {}

    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public broadcastNoteUpdate(nodeId: string, update: Uint8Array) {}

    /** @deprecated Migrated to SyncOrchestrator via NetworkManager. */
    public broadcastNotePush(batches: Array<{nodeId: string, update: Uint8Array}>) {}


    destroy() {
        this.strategies.forEach(strategy => strategy.destroy());
        this.strategies.clear();
        this.strategyStatuses.clear();
        this.aggregatedPeers = [];
        this.emitAggregatedStatus('disconnected');
    }

    getPeers(): PeerInfo[] {
        return this.aggregatedPeers;
    }

    /**
     * Returns a list of active WebRTC connections across all strategies.
     * Each entry contains peer metadata and the strategy ID.
     */
    public getActiveWebRTCConnections() {
        const connections: { peer: PeerInfo, strategyId: StrategyId, sourceType: string, trysteroId: string }[] = [];
        
        this.strategies.forEach((strategy, id) => {
            const room = strategy.getRoom();
            if (strategy.isConnected() && room) {
                const trysteroPeers: string[] = room.getPeers() || [];
                trysteroPeers.forEach(tId => {
                    const peer = this.aggregatedPeers.find(p => p.peerId === tId);
                    if (peer) {
                        connections.push({
                            peer,
                            strategyId: id,
                            sourceType: id,
                            trysteroId: tId
                        });
                    }
                });
            }
        });
        
        return connections;
    }

    public getSignalingStatuses(): Map<StrategyId, import('../interfaces/p2p-types').SignalingStatus> {
        const statuses = new Map<StrategyId, import('../interfaces/p2p-types').SignalingStatus>();
        this.strategies.forEach((strategy, id) => {
            statuses.set(id, strategy.getSignalingStatus());
        });
        return statuses;
    }

    public getPeerProvider(loroId: string): { strategyId: StrategyId, peer: PeerInfo } | null {
        for (const strategy of this.strategies.values()) {
            const room = strategy.getRoom();
            if (room) {
                const trysteroPeers: string[] = room.getPeers() || [];
                const peer = this.aggregatedPeers.find(p => p.id === loroId && trysteroPeers.includes(p.peerId || ''));
                if (peer) {
                    return { strategyId: strategy.id, peer };
                }
            }
        }
        return null;
    }

    private recalculateAggregatedStatus() {
        let hasConnected = false;
        let hasConnecting = false;
        let hasError = false;

        this.strategyStatuses.forEach(status => {
            if (status === 'connected') hasConnected = true;
            else if (status === 'connecting') hasConnecting = true;
            else if (status === 'error') hasError = true;
        });

        let newStatus: ConnectionStatus = 'disconnected';
        if (hasConnected) {
            newStatus = 'connected';
        } else if (hasConnecting) {
            newStatus = 'connecting';
        } else if (hasError) {
            newStatus = 'error';
        }

        this.emitAggregatedStatus(newStatus);
    }

    private emitAggregatedStatus(status: ConnectionStatus) {
        if (this.currentAggregatedStatus !== status) {
            this.currentAggregatedStatus = status;
            this.onAggregatedStatusChanged(status);
        }
    }
}
