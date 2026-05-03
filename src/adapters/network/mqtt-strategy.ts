import { LoroDoc, EphemeralStore } from 'loro-crdt';
import { ConnectionStrategy, StrategyId } from '../../core/interfaces/connection-strategy.interface';
import { PeerInfo, ConnectionStatus } from '../../core/interfaces/p2p-types';
import { TrysteroAdapter } from './trystero-adapter';
// @ts-ignore
import { joinRoom, closeAllClients } from 'trystero/mqtt';
import { logger } from '../../utils/logger';
import { ILoroCore, INetworkManager } from '../../core/interfaces';

export class MqttStrategy implements ConnectionStrategy {
    id: StrategyId = 'mqtt';
    name: string = 'MQTT (Internet)';

    private core: ILoroCore | null = null;
    private ephemeral: EphemeralStore | null = null;
    private networkManager: INetworkManager | null = null;
    private trysteroAdapter: TrysteroAdapter | null = null;

    private peerUpdateCallback: ((peers: PeerInfo[]) => void) | null = null;
    private statusCallback: (status: ConnectionStatus) => void = () => { };
    private currentStatus: ConnectionStatus = 'disconnected';

    constructor() {}

    initialize(core: ILoroCore, ephemeral: EphemeralStore, networkManager: INetworkManager): void {
        this.core = core;
        this.ephemeral = ephemeral;
        this.networkManager = networkManager;
    }

    async connect(roomName: string, settings: any): Promise<void> {
        if (!settings.enableMqttDiscovery) return;

        if (!this.core || !this.ephemeral || !this.networkManager) throw new Error('MqttStrategy not initialized correctly');
        if (this.trysteroAdapter) this.disconnect();

        const relayUrls = settings.discoveryServer
            ? [settings.discoveryServer]
            : undefined;


        const mqttCredentials = settings.mqttUsername
            ? { username: settings.mqttUsername, password: settings.mqttPassword || '' }
            : undefined;
        const password = settings.secretKey;

        const fullRoomName = `mqtt-${roomName}`;
        logger.info(`[MqttStrategy] Connecting to room: ${fullRoomName}`);
        this.emitStatus('connecting');

        try {
            // 1. Join the Trystero room
            const roomConfig = {
                appId: 'obsidian-p2p-sync',
                password: password || undefined,
                ...(relayUrls && relayUrls.length > 0 ? { relayUrls } : {}),
                ...(mqttCredentials?.username ? {
                    mqttUsername: mqttCredentials.username,
                    mqttPassword: mqttCredentials.password,
                } : {}),
            };
            const trysteroRoom = joinRoom(roomConfig, fullRoomName);

            // 2. Instantiate and register the multiplexed TrysteroAdapter
            // We pass a "factory" that returns the already-joined room to ensure they share the transport.
            this.trysteroAdapter = new TrysteroAdapter(this.id, () => trysteroRoom);
            await this.trysteroAdapter.connect(fullRoomName, settings);
            this.networkManager.registerAdapter(this.trysteroAdapter);

            this.trysteroAdapter.onPeerJoin(() => this.notifyPeersChanged());
            this.trysteroAdapter.onPeerLeave(() => this.notifyPeersChanged());

            this.emitSignalingStatus('connected');
            this.emitStatus('connected');
        } catch (e) {
            logger.error('[MqttStrategy] Failed to start TrysteroAdapter', e);
            this.emitStatus('error');
            throw e;
        }
    }

    disconnect(): void {
        if (this.trysteroAdapter) {
            this.trysteroAdapter.destroy();
            // @ts-ignore
            closeAllClients();
            this.trysteroAdapter = null;
        }
        logger.info('[MqttStrategy] Disconnected');
        this.notifyPeersChanged();
        this.emitStatus('disconnected');
    }

    destroy(): void {
        this.disconnect();
        this.core = null;
        this.ephemeral = null;
        this.peerUpdateCallback = null;
    }

    isConnected(): boolean {
        return !!this.trysteroAdapter && this.trysteroAdapter.getStatus() === 'connected';
    }

    getPeers(): PeerInfo[] {
        // Peer list is now managed by SyncOrchestrator; strategies just report raw transport status.
        return [];
    }

    onPeerUpdate(callback: (peers: PeerInfo[]) => void): void {
        this.peerUpdateCallback = callback;
    }

    onStatusChanged(callback: (status: ConnectionStatus) => void): void {
        this.statusCallback = callback;
    }

    private signalingStatusCallback: (status: import('../../core/interfaces/p2p-types').SignalingStatus) => void = () => { };
    private currentSignalingStatus: import('../../core/interfaces/p2p-types').SignalingStatus = 'idle';

    private emitStatus(status: ConnectionStatus) {
        if (this.currentStatus !== status) {
            this.currentStatus = status;
            this.statusCallback(status);
        }
    }

    private emitSignalingStatus(status: import('../../core/interfaces/p2p-types').SignalingStatus) {
        if (this.currentSignalingStatus !== status) {
            this.currentSignalingStatus = status;
            this.signalingStatusCallback(status);
        }
    }

    getSignalingStatus(): import('../../core/interfaces/p2p-types').SignalingStatus {
        return this.currentSignalingStatus;
    }

    onSignalingStatusChanged(callback: (status: import('../../core/interfaces/p2p-types').SignalingStatus) => void): void {
        this.signalingStatusCallback = callback;
    }

    getRoom(): any | null {
        return this.trysteroAdapter?.getRoom() || null;
    }

    private notifyPeersChanged() {
        if (this.peerUpdateCallback) {
            this.peerUpdateCallback(this.getPeers());
        }
    }
}
