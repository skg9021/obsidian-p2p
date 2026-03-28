import { Platform } from 'obsidian';
import { LANDiscoveryService, DiscoveryPeerInfo } from './lan-discovery.service';
import { logger } from './logger.service';
import P2PSyncPlugin from '../main';
import { LoroService } from './loro.service';

/**
 * Handles the leader election for the local network strategy to determine
 * which device should act as the signaling server (Local Host).
 */
export class LocalNetworkHostElectionService {
    public lanDiscoveryService: LANDiscoveryService;
    public isLocalHost: boolean = false;
    private leaderElectionTimeout: number | null = null;
    private loro: LoroService;
    private initialized = false;

    constructor(private app: any, private settings: any, loro: LoroService) {
        this.loro = loro;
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
        await this.startElection();
    }

    public stop() {
        this.cancelLeaderElection();
        this.lanDiscoveryService.stop();
        this.isLocalHost = false;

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
            const targetPort = this.settings.localSyncPort || 8080;

            // Note: Accessing localServerService via generic plugin reference or passed in?
            // For now, assume it's available or we'll need to pass it. 
            // Better to refactor main to expose it.
            const ips = await (this.app as any).plugins.plugins['obsidian-plugin-p2p']?.localServer.getLocalIPs() || [];
            
            const ipDisplay = ips.length > 0 ? ips[0] : 'localhost';
            this.settings.discoveredLocalAddress = `ws://${ipDisplay}:${targetPort}`;

            await (this.app as any).plugins.plugins['obsidian-plugin-p2p']?.localServer.startServer();
            logger.info(`Local signaling server started on port ${targetPort}`);

            this.lanDiscoveryService.startBroadcasting({
                deviceId: this.loro.peerId,
                name: this.settings.deviceName,
                ip: null,
                port: targetPort
            });

            this.loro.setLocalNetworkMetadata(ips, true, targetPort);
            await this.loro.providerManager.connectStrategy('local', roomName, this.settings);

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
        // Simple manual connect via ProviderManager
        await this.loro.providerManager.connectStrategy('local', roomName, this.settings);
    }

    private async handleDiscoveredHost(host: DiscoveryPeerInfo) {
        if (!this.settings.enableLocalSync) return;

        if (this.isLocalHost) {
            const myId = this.loro.peerId;
            if (this.settings.isPrimaryHost) {
                logger.info(`[Split-Brain] Another host detected, but we are manually forced as Host. Remaining Host.`);
            } else if (host.deviceId < myId) {
                logger.info(`[Split-Brain] Another host with lower deviceID detected. Stepping down.`);
                (this.app as any).plugins.plugins['obsidian-plugin-p2p']?.localServer.stopServer();
                this.lanDiscoveryService.stopBroadcasting();
                this.lanDiscoveryService.startListening();
                this.isLocalHost = false;

                this.loro.setLocalNetworkMetadata([], false);

                const roomName = this.settings.secretKey || 'default-room';
                this.loro.providerManager.disconnectStrategy('local');
                this.connectToDiscoveredHost(host, roomName);
            }
        } else if (!this.leaderElectionTimeout) {
            const url = `ws://${host.ip}:${host.port}`;
            if (this.settings.discoveredLocalAddress !== url) {
                const roomName = this.settings.secretKey || 'default-room';
                this.loro.providerManager.disconnectStrategy('local');
                this.connectToDiscoveredHost(host, roomName);
            }
        }
    }

    private async handleLostHost(host: DiscoveryPeerInfo) {
        if (!this.settings.enableLocalSync) return;

        const hostUrl = `ws://${host.ip}:${host.port}`;
        if (!this.isLocalHost && this.settings.discoveredLocalAddress === hostUrl) {
            logger.info(`Host ${host.name} lost UDP heartbeat.`);
            this.loro.providerManager.disconnectStrategy('local');
            this.startElection();
        }
    }
}
