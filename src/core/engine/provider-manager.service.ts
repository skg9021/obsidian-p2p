import { ConnectionStrategy, StrategyId } from '../interfaces/connection-strategy.interface';
import { logger } from '../../utils/logger';
import { PeerInfo, ConnectionStatus } from '../interfaces/p2p-types';
import type { EphemeralStore } from 'loro-crdt';
import { debounce, Events } from 'obsidian';
import { IProviderManager, ILoroCore, NoteLocalMeta } from '../interfaces';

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

    constructor(private events: Events) { }

    /**
     * Initialize strategies with the Loro document core.
     */
    public setupLoro(core: ILoroCore, ephemeral: EphemeralStore) {
        this.core = core;
        this.ephemeral = ephemeral;
        this.strategies.forEach(strategy => {
            strategy.initialize(core, ephemeral);
        });
    }

    registerStrategy(strategy: ConnectionStrategy) {
        if (this.strategies.has(strategy.id)) {
            logger.warn(`[ProviderManager] Strategy ${strategy.id} already registered. Overwriting.`);
            this.strategies.get(strategy.id)?.destroy();
        }
        this.strategies.set(strategy.id, strategy);
        this.strategyStatuses.set(strategy.id, 'disconnected');

        // Listen to peer updates from this strategy
        strategy.onPeerUpdate(() => {
            this.recalculateAggregatedPeers();
        });

        // Listen to status updates from this strategy
        strategy.onStatusChanged((status) => {
            this.strategyStatuses.set(strategy.id, status);
            this.recalculateAggregatedStatus();
            
            // If connected, sync the note-sync callbacks
            if (status === 'connected' && strategy.provider) {
                this.setupNoteSyncCallbacks(strategy);
                
                // Wire the provider's sync-complete signal to the internal event bus.
                // This triggers SyncOrchestrator to broadcast the note manifest to peers.
                if (
                    typeof strategy.provider.onSyncSessionComplete === 'function' && 
                    !this.syncCompleteRegistered.has(strategy.provider)
                ) {
                    this.syncCompleteRegistered.add(strategy.provider);
                    strategy.provider.onSyncSessionComplete(() => {
                        logger.debug('[ProviderManager] Sync session complete. Triggering manifest broadcast.');
                        this.events.trigger('loro:sync-session-complete');
                    });
                }
            }
        });

        // Listen to signaling status updates
        strategy.onSignalingStatusChanged((status) => {
            this.signalingStatuses.set(strategy.id, status);
            this.onSignalingStatusChanged(strategy.id, status);
        });
    }

    private setupNoteSyncCallbacks(strategy: ConnectionStrategy) {
        if (strategy.provider && typeof strategy.provider.setNoteSyncCallbacks === 'function') {
            strategy.provider.setNoteSyncCallbacks(
                (nodeId: string, update: Uint8Array) => {
                    this.events.trigger('note:remote-update', nodeId, update);
                },
                (batches: Array<{nodeId: string, update: Uint8Array}>) => {
                    this.events.trigger('note:push-received', batches);
                }
            );
        }

        // Setup manifest callback
        if (strategy.provider && typeof strategy.provider.setNoteManifestCallback === 'function') {
            strategy.provider.setNoteManifestCallback(
                (manifest, peerId) => {
                    this.events.trigger('note:manifest-received', manifest, peerId, strategy.id);
                }
            );
        }

        // Setup request callback
        if (strategy.provider && typeof strategy.provider.setNoteRequestCallback === 'function') {
            strategy.provider.setNoteRequestCallback(
                (nodeId: string, peerId: string) => {
                    this.events.trigger('note:snapshot-requested', nodeId, peerId, strategy.id);
                }
            );
        }

        // Setup reset callback
        if (strategy.provider && typeof strategy.provider.setNoteResetCallback === 'function') {
            strategy.provider.setNoteResetCallback(
                (nodeId, resetHash, snapshot, peerId) => {
                    this.events.trigger('note:reset-received', nodeId, resetHash, snapshot, peerId);
                }
            );
        }

        // Setup VV request callback
        if (strategy.provider && typeof strategy.provider.setNoteVVRequestCallback === 'function') {
            strategy.provider.setNoteVVRequestCallback(
                (nodeId, vv, peerId) => {
                    this.events.trigger('note:vv-req-received', nodeId, vv, peerId, strategy.id);
                }
            );
        }

        // Setup VV response callback
        if (strategy.provider && typeof strategy.provider.setNoteVVResponseCallback === 'function') {
            strategy.provider.setNoteVVResponseCallback(
                (nodeId, update, peerId) => {
                    this.events.trigger('note:vv-res-received', nodeId, update, peerId, strategy.id);
                }
            );
        }
    }

    /**
     * Broadcasts the local note manifest to all connected peers.
     * Called after the root doc handshake completes.
     * @param manifest - Map of nodeId → { hash, frontiers }.
     * @param targetPeerId - Optional. If provided, sends only to this peer.
     */
    public broadcastNoteManifest(manifest: Record<string, NoteLocalMeta>, targetPeerId?: string) {
        this.strategies.forEach(strategy => {
            if (strategy.isConnected() && strategy.provider?.broadcastNoteManifest) {
                strategy.provider.broadcastNoteManifest(manifest, targetPeerId);
            }
        });
    }

    public sendNoteRequest(nodeId: string, peerId: string): void {
        const strategy = this.findStrategyForPeer(peerId);
        if (strategy) {
            strategy.provider.sendNoteRequest(nodeId, peerId);
        }
    }

    public sendNoteSnapshot(nodeId: string, snapshot: Uint8Array, peerId: string): void {
        const strategy = this.findStrategyForPeer(peerId);
        if (strategy) {
            strategy.provider.sendNoteSnapshot(nodeId, snapshot, peerId);
        }
    }

    public sendNoteVVReq(nodeId: string, vv: Uint8Array, peerId: string) {
        const strategy = this.findStrategyForPeer(peerId);
        if (strategy?.provider?.sendNoteVVReq) {
            strategy.provider.sendNoteVVReq(nodeId, vv, peerId);
        }
    }

    public sendNoteVVRes(nodeId: string, update: Uint8Array, peerId: string) {
        const strategy = this.findStrategyForPeer(peerId);
        if (strategy?.provider?.sendNoteVVRes) {
            strategy.provider.sendNoteVVRes(nodeId, update, peerId);
        }
    }

    private findStrategyForPeer(peerId: string): ConnectionStrategy | undefined {
        for (const strategy of this.strategies.values()) {
            if (strategy.getPeers().some(p => p.id === peerId)) {
                return strategy;
            }
        }
        return undefined;
    }

    public sendNoteReset(nodeId: string, resetHash: string, snapshot: Uint8Array, peerId: string) {
        this.strategies.forEach(strategy => {
            if (strategy.isConnected() && strategy.provider?.sendNoteReset) {
                strategy.provider.sendNoteReset({ nodeId, resetHash, snapshot }, peerId);
            }
        });
    }

    public setNoteVVRequestCallback(cb: (nodeId: string, vv: Uint8Array, peerId: string) => void) {
        this.events.on('note:vv-requested', cb);
    }

    public setNoteVVResponseCallback(cb: (nodeId: string, update: Uint8Array, peerId: string) => void) {
        this.events.on('note:vv-received', cb);
    }

    public setNoteResetCallback(cb: (nodeId: string, resetHash: string, snapshot: Uint8Array, peerId: string) => void) {
        this.events.on('note:reset-received', cb);
    }

    public setNoteRequestCallback(cb: (nodeId: string, peerId: string) => void) {
        this.events.on('note:snapshot-requested', cb);
    }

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

    public broadcast(data: Uint8Array) {
        this.strategies.forEach(strategy => {
            if (strategy.isConnected() && strategy.provider) {
                strategy.provider.broadcast(data);
            }
        });
    }

    public broadcastNoteUpdate(nodeId: string, update: Uint8Array) {
        this.strategies.forEach(strategy => {
            if (strategy.isConnected() && strategy.provider && typeof strategy.provider.broadcastNoteUpdate === 'function') {
                strategy.provider.broadcastNoteUpdate(nodeId, update);
            }
        });
    }

    public broadcastNotePush(batches: Array<{nodeId: string, update: Uint8Array}>) {
        this.strategies.forEach(strategy => {
            if (strategy.isConnected() && strategy.provider && typeof strategy.provider.broadcastNotePush === 'function') {
                strategy.provider.broadcastNotePush(batches);
            }
        });
    }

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
            const provider = strategy.provider;
            if (strategy.isConnected() && provider && (provider as any).room) {
                const trysteroPeers: string[] = (provider as any).room.getPeers() || [];
                trysteroPeers.forEach(tId => {
                    const peer = (provider as any).getPeers().find((p: any) => p.peerId === tId);
                    if (peer) {
                        connections.push({
                            peer,
                            strategyId: id,
                            sourceType: (provider as any).getSourceType ? (provider as any).getSourceType() : id,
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

    public getPeerProvider(loroId: string): { provider: any, strategyId: StrategyId, peer: PeerInfo } | null {
        // Return the provider and strategy associated with the peer if available
        for (const strategy of this.strategies.values()) {
            const provider = strategy.provider;
            if (provider && (provider as any).getPeerByLoroId) {
                const peer = (provider as any).getPeerByLoroId(loroId);
                if (peer) {
                    return { provider, strategyId: strategy.id, peer };
                }
            }
        }
        return null;
    }

    /**
     * Aggregates peers from all strategies and merges duplicate clients.
     * Determines 'source' (local, internet, both) based on which strategies see the client.
     */
    public recalculateAggregatedPeers = debounce(() => {
        // Map of PeerId -> Set of StrategyIds that see this client
        const peerNoticedBy = new Map<string, Set<StrategyId>>();
        // Map of PeerId -> Basic Peer Info (name, ip, isHost) - keep latest
        const peerData = new Map<string, Omit<PeerInfo, 'source'>>();

        this.strategies.forEach((strategy, strategyId) => {
            const strategyPeers = strategy.getPeers();
            strategyPeers.forEach(peer => {
                if (!peerNoticedBy.has(peer.id)) {
                    peerNoticedBy.set(peer.id, new Set());
                }
                peerNoticedBy.get(peer.id)?.add(strategyId);

                // Update basic data
                peerData.set(peer.id, {
                    id: peer.id,
                    name: peer.name,
                    ip: peer.ip,
                    port: peer.port,
                    isHost: peer.isHost || peerData.get(peer.id)?.isHost
                });
            });
        });

        const newAggregatedList: PeerInfo[] = [];

        peerData.forEach((info, peerId) => {
            const seenBy = peerNoticedBy.get(peerId);
            if (!seenBy) return;

            let source: PeerInfo['source'] = 'unknown';
            const seenByLocal = seenBy.has('local');
            const seenByMqtt = seenBy.has('mqtt');

            if (seenByLocal && seenByMqtt) {
                source = 'both';
            } else if (seenByLocal) {
                source = 'local';
            } else if (seenByMqtt) {
                source = 'internet';
            } else {
                source = 'internet';
            }

            newAggregatedList.push({
                ...info,
                source
            });
        });

        // Equality check: only emit if the list has actually changed
        if (this.isPeerListEqual(this.aggregatedPeers, newAggregatedList)) {
            return;
        }

        this.aggregatedPeers = newAggregatedList;
        this.onPeersUpdatedCallbacks.forEach(cb => cb(this.aggregatedPeers));
    }, 500, true);

    private isPeerListEqual(listA: PeerInfo[], listB: PeerInfo[]): boolean {
        if (listA.length !== listB.length) return false;
        
        // Sort both by ID to compare
        const sortedA = [...listA].sort((a,b) => a.id.localeCompare(b.id));
        const sortedB = [...listB].sort((a,b) => a.id.localeCompare(b.id));

        for (let i = 0; i < sortedA.length; i++) {
            const a = sortedA[i];
            const b = sortedB[i];
            if (a.id !== b.id || a.source !== b.source || a.name !== b.name || a.isHost !== b.isHost || a.ip !== b.ip) {
                return false;
            }
        }
        return true;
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
