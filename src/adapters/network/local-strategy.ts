import { LoroDoc, EphemeralStore } from 'loro-crdt';
import { ConnectionStrategy, StrategyId } from '../../core/interfaces/connection-strategy.interface';
import { PeerInfo, ConnectionStatus } from '../../core/interfaces/p2p-types';
import { joinRoom as joinLocalRoom } from './trystero-local-strategy';
import { TrysteroAdapter } from './trystero-adapter';
import { logger } from '../../utils/logger';
import { ILoroCore, INetworkManager } from '../../core/interfaces';

export class LocalStrategy implements ConnectionStrategy {
    id: StrategyId = 'local';
    name: string = 'Local Network (LAN)';

    private core: ILoroCore | null = null;
    private ephemeral: EphemeralStore | null = null;
    private networkManager: INetworkManager | null = null;
    private trysteroAdapter: TrysteroAdapter | null = null;

    private peerUpdateCallback: ((peers: PeerInfo[]) => void) | null = null;
    private statusCallback: (status: ConnectionStatus) => void = () => { };
    private currentStatus: ConnectionStatus = 'disconnected';
    private isConnecting: boolean = false;
    private currentSignalingUrl?: string;

    constructor() {}

    initialize(core: ILoroCore, ephemeral: EphemeralStore, networkManager: INetworkManager): void {
        this.core = core;
        this.ephemeral = ephemeral;
        this.networkManager = networkManager;
    }

    async connect(roomName: string, settings: any): Promise<void> {
        let signalingUrl = settings.discoveredLocalAddress;
        
        if (!settings.enableLocalSync) {
            logger.debug('[LocalStrategy] Local sync disabled in settings. Skipping connect.');
            return;
        }

        if (!signalingUrl) {
            logger.debug('[LocalStrategy] No signaling URL discovered yet. Waiting for host election.');
            return;
        }

        if (!this.core || !this.ephemeral || !this.networkManager) {
            logger.warn('[LocalStrategy] Cannot connect: core, ephemeral, or network manager not initialized.');
            return;
        }

        if (this.isConnecting) {
            logger.debug(`[LocalStrategy] Connection attempt already in progress. Ignoring redundant call.`);
            return;
        }

        const fullRoomName = `lan-${roomName}`;
        
        // Skip if already connected to the same room and URL
        if (this.trysteroAdapter && 
            this.trysteroAdapter.getStatus() === 'connected' &&
            this.currentSignalingUrl === signalingUrl) {
            logger.debug(`[LocalStrategy] Already connected to ${fullRoomName} at ${signalingUrl}. Skipping.`);
            return;
        }

        this.currentSignalingUrl = signalingUrl;
        this.isConnecting = true;
        try {
            if (this.trysteroAdapter) {
                logger.info(`[LocalStrategy] Disconnecting existing adapter before connecting to ${fullRoomName}`);
                this.disconnect();
            }

            logger.info(`[LocalStrategy] Connecting to room: ${fullRoomName} via ${signalingUrl}`);
            this.emitStatus('connecting');


            const trysteroRoom = joinLocalRoom({
                appId: 'obsidian-p2p-local',
                password: settings.secretKey || undefined,
                clientUrl: signalingUrl,
                settings: settings,
            }, fullRoomName);

            // Listen to signaling events from our custom strategy relay (socketProxy)
            if (trysteroRoom.relay) {
                trysteroRoom.relay.addEventListener('signaling-status', (status: import('../../core/interfaces/p2p-types').SignalingStatus) => {
                    this.emitSignalingStatus(status);
                });
            }

            // Instantiate and register the multiplexed TrysteroAdapter
            this.trysteroAdapter = new TrysteroAdapter(this.id, () => trysteroRoom);
            await this.trysteroAdapter.connect(fullRoomName, settings);
            this.networkManager.registerAdapter(this.trysteroAdapter);

            this.trysteroAdapter.onPeerJoin(() => this.notifyPeersChanged());
            this.trysteroAdapter.onPeerLeave(() => this.notifyPeersChanged());

            this.emitStatus('connected');
        } catch (e) {
            logger.error('[LocalStrategy] Failed to start TrysteroAdapter', e);
            this.emitStatus('error');
            throw e;
        } finally {
            this.isConnecting = false;
        }
    }

    disconnect(): void {
        if (this.trysteroAdapter) {
            this.trysteroAdapter.destroy();
            this.trysteroAdapter = null;
        }
        logger.info('[LocalStrategy] Disconnected');
        this.currentSignalingUrl = undefined;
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
