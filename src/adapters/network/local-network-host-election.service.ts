import { App, Platform } from 'obsidian';
import { LANDiscoveryService, DiscoveryPeerInfo } from './lan-discovery.service';
import { logger } from '../../utils/logger';
import P2PSyncPlugin from '../../main';
import { LoroService } from '../../core/engine/loro.service';
import { INetworkManager } from '../../core/interfaces/network';

/**
 * Handles the leader election for the local network strategy to determine
 * which device should act as the signaling server (Local Host).
 */
export class LocalNetworkHostElectionService {
    public lanDiscoveryService: LANDiscoveryService;
    public isLocalHost: boolean = false;
    private leaderElectionTimeout: number | null = null;
    private app: App;
    private settings: any;
    private initialized = false;

    constructor(
        private plugin: P2PSyncPlugin, 
        private loro: LoroService,
        private networkManager: INetworkManager
    ) {
        this.app = plugin.app;
        this.settings = plugin.settings;
        this.lanDiscoveryService = new LANDiscoveryService();
        this.lanDiscoveryService.on('discover', (peerInfo: DiscoveryPeerInfo) => {
            this.handleDiscoveredHost(peerInfo);
        });
        this.lanDiscoveryService.on('lose', (peerInfo: DiscoveryPeerInfo) => {
            this.handleLostHost(peerInfo);
        });
    }

    public async initialize() {
        if (this.initialized) return;
        this.initialized = true;
        this.lanDiscoveryService.setMyDeviceId(this.loro.peerId);
        await this.startElection();
    }

    public stop() {
        this.cancelLeaderElection();
        this.lanDiscoveryService.stop();
        this.isLocalHost = false;
        this.settings.discoveredLocalAddress = null;

        this.loro.setLocalNetworkMetadata([], false);
    }

    public destroy() {
        this.stop();
    }

    private cancelLeaderElection() {
        if (this.leaderElectionTimeout) {
            window.clearTimeout(this.leaderElectionTimeout);
            this.leaderElectionTimeout = null;
        }
    }

    public async startElection() {
        const roomName = this.settings.secretKey || 'default-room';
        this.cancelLeaderElection();
        this.isLocalHost = false;

        this.lanDiscoveryService.stop();

        if (Platform.isMobile) {
            logger.info('Mobile device: Establishing connection as Local Client...');
            if (this.settings.discoveredLocalAddress) {
                this.connectLocalClient(this.settings.discoveredLocalAddress, roomName);
            }
        } else {
            // Desktop: Clear stale discovery address to prevent premature connections
            this.settings.discoveredLocalAddress = null;
            
            if (this.settings.isPrimaryHost) {
                logger.info('Desktop device: Forcing promotion to Host due to manual override...');
                this.promoteToHost(roomName);
            } else {
                logger.info('Desktop device: Initiating LAN Discovery Leader Election...');
                this.lanDiscoveryService.startListening();

                this.leaderElectionTimeout = window.setTimeout(() => {
                    this.leaderElectionTimeout = null;
                    const peers = this.lanDiscoveryService.getDiscoveredPeers();

                    if (peers.length > 0) {
                        const host = peers[0];
                        logger.info(`Found existing host ${host.name} (${host.deviceId}). Acting as Client.`);
                        this.connectToDiscoveredHost(host, roomName);
                    } else {
                        this.promoteToHost(roomName);
                    }
                }, 3000);
            }
        }
    }

    public async promoteToHost(roomName: string) {
        logger.info('Promoting self to Local Network Host...');
        this.isLocalHost = true;

        try {
            // Ensure no stale local connections before promoting
            this.networkManager.getAdapter('local')?.disconnect();
            
            const targetPort = this.settings.localSyncPort || 3030;
            const ips = await this.plugin.localServer.getLocalIPs();
            const ipDisplay = ips.length > 0 ? ips[0] : 'localhost';
            
            // Loopback is more reliable for connecting to our OWN server
            this.settings.discoveredLocalAddress = `ws://localhost:${targetPort}`;

            await this.plugin.localServer.startServer();
            logger.info(`Local signaling server started on port ${targetPort}`);

            this.lanDiscoveryService.startBroadcasting({
                deviceId: this.loro.peerId,
                name: this.settings.deviceName,
                ip: null,
                port: targetPort
            });

            this.loro.setLocalNetworkMetadata(ips, true, targetPort);
            await this.networkManager.getAdapter('local')?.connect(roomName, this.settings);

        } catch (e) {
            logger.error('Failed to promote to Host', e);
            this.isLocalHost = false;
        }
    }

    private async connectToDiscoveredHost(host: DiscoveryPeerInfo, roomName: string) {
        if (!host.ip) return;

        const url = `ws://${host.ip}:${host.port}`;
        logger.info(`Connecting to discovered host at ${url}`);
        this.settings.discoveredLocalAddress = url;
        this.connectLocalClient(url, roomName);
    }

    public async connectLocalClient(url: string, roomName: string) {
        this.settings.discoveredLocalAddress = url;
        const localAdapter = this.networkManager.getAdapter('local');
        if (localAdapter) {
            if (localAdapter.getStatus() === 'connected' || localAdapter.getStatus() === 'connecting') {
                await localAdapter.disconnect();
            }
            await localAdapter.connect(roomName, this.settings);
        }
    }

    private async handleDiscoveredHost(host: DiscoveryPeerInfo) {
        if (!this.settings.enableLocalSync) return;

        // Don't flip-flop if we are already connected to this EXACT host
        if (!this.isLocalHost && this.settings.discoveredLocalAddress === `ws://${host.ip}:${host.port}`) {
            return;
        }

        if (this.isLocalHost) {
            const myId = this.loro.peerId;
            if (this.settings.isPrimaryHost) {
                logger.info(`[Split-Brain] Another host detected, but we are manually forced as Host. Remaining Host.`);
            } else if (host.deviceId < myId) {
                logger.info(`[Split-Brain] Another host with lower deviceID detected. Stepping down.`);
                this.plugin.localServer.stopServer();
                this.lanDiscoveryService.stopBroadcasting();
                this.lanDiscoveryService.startListening();
                this.isLocalHost = false;

                this.loro.setLocalNetworkMetadata([], false);

                const roomName = this.settings.secretKey || 'default-room';
                this.networkManager.getAdapter('local')?.disconnect();
                this.connectToDiscoveredHost(host, roomName);
            }
        } else if (!this.leaderElectionTimeout) {
            const url = `ws://${host.ip}:${host.port}`;
            if (this.settings.discoveredLocalAddress !== url) {
                logger.info(`[LeaderElection] New Host discovered via UDP: ${url}. Switching...`);
                const roomName = this.settings.secretKey || 'default-room';
                this.networkManager.getAdapter('local')?.disconnect();
                this.connectToDiscoveredHost(host, roomName);
            }
        }
    }

    private async handleLostHost(host: DiscoveryPeerInfo) {
        if (!this.settings.enableLocalSync) return;

        const hostUrl = `ws://${host.ip}:${host.port}`;
        if (!this.isLocalHost && this.settings.discoveredLocalAddress === hostUrl) {
            logger.info(`Host ${host.name} lost UDP heartbeat.`);
            this.networkManager.getAdapter('local')?.disconnect();
            this.startElection();
        }
    }
}
