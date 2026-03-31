import { LoroDoc, EphemeralStore } from 'loro-crdt';
import { ConnectionStrategy, StrategyId } from './connection-strategy.interface';
import { PeerInfo, ConnectionStatus } from '../p2p-types';
import { LoroProvider } from '../loro-trystero/provider';
import { joinRoom as joinLocalRoom } from '../trystero-local-strategy';
import { logger } from '../logger.service';

export class LocalStrategy implements ConnectionStrategy {
    id: StrategyId = 'local';
    name: string = 'Local Network (LAN)';

    private doc: LoroDoc | null = null;
    private ephemeral: EphemeralStore | null = null;
    public provider: LoroProvider | null = null;

    private peerUpdateCallback: ((peers: PeerInfo[]) => void) | null = null;
    private statusCallback: (status: ConnectionStatus) => void = () => { };
    private currentStatus: ConnectionStatus = 'disconnected';

    constructor() {}

    initialize(doc: LoroDoc, ephemeral: EphemeralStore): void {
        this.doc = doc;
        this.ephemeral = ephemeral;
        
        // If we already have a provider, we must update its doc reference and re-initialize it
        if (this.provider) {
            logger.info(`[LocalStrategy] Refreshing provider with new LoroDoc...`);
            this.provider.doc = doc;
            this.provider.ephemeral = ephemeral;
            // Note: Since LoroProvider subscriptions are tied to the doc instance,
            // the safest path is to recreate the provider or re-run setupSync.
            // For now, we'll re-instantiate to ensure all internal listeners are fresh.
            this.connect(this.provider.options.roomName.replace('lan-', ''), { 
                secretKey: this.provider.options.roomName.split('-').pop(), // Approximation
                enableLocalSync: true 
            });
        }
    }

    async connect(roomName: string, settings: any): Promise<void> {
        let signalingUrl = settings.discoveredLocalAddress;
        if (!settings.enableLocalSync || !signalingUrl) return;

        if (!this.doc || !this.ephemeral) throw new Error('LocalStrategy not initialized with doc/ephemeral');
        if (this.provider) this.disconnect();

        const fullRoomName = `lan-${roomName}`;
        logger.info(`[LocalStrategy] Connecting to room: ${fullRoomName} via ${signalingUrl}`);
        this.emitStatus('connecting');

        try {
            const trysteroRoom = joinLocalRoom({
                appId: 'obsidian-p2p-local',
                password: settings.secretKey || undefined,
                clientUrl: signalingUrl,
                settings: settings,
            }, fullRoomName);

            this.provider = new LoroProvider(
                this.doc,
                trysteroRoom,
                this.ephemeral,
                {
                    roomName: fullRoomName,
                    clientId: this.doc.peerIdStr,
                    source: 'local',
                    syncDeltaFrequency: settings.syncDeltaFrequency,
                    enableDebugLogs: settings.enableDebugLogs
                }
            );

            this.provider.onStatusChanged((status) => {
                this.emitStatus(status);
            });

            this.provider.onPeerUpdate(() => {
                this.notifyPeersChanged();
            });

            this.emitStatus('connected');
        } catch (e) {
            logger.error('[LocalStrategy] Failed to start LoroProvider', e);
            this.emitStatus('error');
            throw e;
        }
    }

    disconnect(): void {
        if (this.provider) {
            this.provider.destroy();
            this.provider = null;
            logger.info('[LocalStrategy] Disconnected');
        }
        this.notifyPeersChanged();
        this.emitStatus('disconnected');
    }

    destroy(): void {
        this.disconnect();
        this.doc = null;
        this.ephemeral = null;
        this.peerUpdateCallback = null;
    }

    isConnected(): boolean {
        return !!this.provider;
    }

    getPeers(): PeerInfo[] {
        if (!this.provider) return [];
        return this.provider.getPeers().map(p => ({ ...p, source: 'local' as const }));
    }

    onPeerUpdate(callback: (peers: PeerInfo[]) => void): void {
        this.peerUpdateCallback = callback;
    }

    onStatusChanged(callback: (status: ConnectionStatus) => void): void {
        this.statusCallback = callback;
    }

    private emitStatus(status: ConnectionStatus) {
        if (this.currentStatus !== status) {
            this.currentStatus = status;
            this.statusCallback(status);
        }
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
