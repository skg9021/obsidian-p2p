import { LoroDoc, EphemeralStore } from 'loro-crdt';
import { ConnectionStrategy, StrategyId } from '../../core/interfaces/connection-strategy.interface';
import { PeerInfo, ConnectionStatus } from '../../core/interfaces/p2p-types';
import { LoroProvider } from './loro-trystero-provider';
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
    public provider: LoroProvider | null = null;
    private trysteroAdapter: TrysteroAdapter | null = null;

    private peerUpdateCallback: ((peers: PeerInfo[]) => void) | null = null;
    private statusCallback: (status: ConnectionStatus) => void = () => { };
    private currentStatus: ConnectionStatus = 'disconnected';

    constructor() {}

    initialize(core: ILoroCore, ephemeral: EphemeralStore, networkManager: INetworkManager): void {
        this.core = core;
        this.ephemeral = ephemeral;
        this.networkManager = networkManager;

        if (this.provider) {
            logger.info(`[MqttStrategy] Refreshing provider with new LoroCore...`);
            this.provider.core = core;
            this.provider.ephemeral = ephemeral;
            // Re-connect to refresh internal Trystero listeners with new doc
            const originalRoom = this.provider.options.roomName.replace('mqtt-', '');
            this.connect(originalRoom, { 
                secretKey: originalRoom, 
                enableMqttDiscovery: true 
            });
        }
    }

    async connect(roomName: string, settings: any): Promise<void> {
        if (!settings.enableMqttDiscovery) return;

        if (!this.core || !this.ephemeral || !this.networkManager) throw new Error('MqttStrategy not initialized correctly');
        if (this.provider) this.disconnect();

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

            // 3. Keep LoroProvider for legacy root doc sync and presence
            this.provider = new LoroProvider(
                this.core,
                trysteroRoom,
                this.ephemeral,
                {
                    roomName: fullRoomName,
                    clientId: this.core.peerIdStr,
                    source: 'internet',
                    syncDeltaFrequency: settings.syncDeltaFrequency,
                    enableDebugLogs: settings.enableDebugLogs,
                    deviceName: settings.deviceName
                }
            );

            this.provider.onStatusChanged((status) => {
                this.emitStatus(status);
            });

            this.provider.onPeerUpdate(() => {
                this.notifyPeersChanged();
            });

            this.emitSignalingStatus('connected');
            this.emitStatus('connected');
        } catch (e) {
            logger.error('[MqttStrategy] Failed to start LoroProvider', e);
            this.emitStatus('error');
            throw e;
        }
    }

    disconnect(): void {
        if (this.provider) {
            this.provider.destroy();
            // @ts-ignore
            closeAllClients();
            this.provider = null;
        }
        if (this.trysteroAdapter) {
            this.trysteroAdapter.destroy();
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
        return !!this.provider;
    }

    getPeers(): PeerInfo[] {
        if (!this.provider) return [];
        return this.provider.getPeers().map(p => ({ ...p, source: 'internet' as const }));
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

    getUnderlyingProvider(): any {
        return this.provider;
    }

    private notifyPeersChanged() {
        if (this.peerUpdateCallback) {
            this.peerUpdateCallback(this.getPeers());
        }
    }
}
