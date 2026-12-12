import { App, Platform } from 'obsidian';
import { LANDiscoveryService, DiscoveryPeerInfo } from './lan-discovery.service';
import { closeLocalSocket } from './trystero-local-strategy';
import { logger } from '../../utils/logger';
import P2PSyncPlugin from '../../main';
import { LoroService } from '../../core/engine/loro.service';
import { INetworkManager } from '../../core/interfaces/network';

/**
 * Validates whether the given string is a valid host or IP address.
 */
export function isValidHostOrIP(address: string): boolean {
    if (!address || typeof address !== 'string') return false;
    const trimmed = address.trim();
    if (trimmed.length === 0) return false;

    // Strip ws:// or wss:// prefix if present
    const hostPort = trimmed.replace(/^wss?:\/\//, '');
    const host = hostPort.split(':')[0];

    if (!host || host.endsWith('.') || host.startsWith('.')) return false;

    // IPv4 check: if host consists only of digits and dots, verify 4 valid octets
    if (/^[\d\.]+$/.test(host)) {
        const parts = host.split('.');
        if (parts.length !== 4) return false;
        return parts.every(p => p.length > 0 && !isNaN(Number(p)) && Number(p) >= 0 && Number(p) <= 255);
    }

    // Hostname check: alphanumeric, hyphens, dots
    return /^[a-zA-Z0-9\.-]+$/.test(host);
}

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
        this.lanDiscoveryService.stopBroadcasting();

        if (this.plugin.localServer) {
            this.plugin.localServer.stopServer();
        }

        closeLocalSocket();
        this.networkManager.getAdapter('local')?.disconnect();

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
        this.stop();

        if (!this.settings.enableLocalSync || this.settings.localNetworkMode === 'off') {
            logger.info('[LocalNetwork] Local network sync is disabled or set to Off.');
            return;
        }

        const mode = this.settings.localNetworkMode || 'auto';

        switch (mode) {
            case 'server': {
                if (Platform.isMobile) {
                    logger.error('[LocalNetwork] Cannot start server on mobile OS due to packaging limitations.');
                    return;
                }
                logger.info('[LocalNetwork] Server Mode: Promoting self to Host immediately.');
                await this.promoteToHost(roomName);
                break;
            }

            case 'client': {
                logger.info('[LocalNetwork] Client Mode: Connecting to configured server address...');
                let address = (this.settings.manualServerAddress || '').trim();
                const port = this.settings.manualServerPort || 3030;
                if (!address) {
                    logger.warn('[LocalNetwork] Client Mode: No manual server address configured.');
                    return;
                }
                if (!isValidHostOrIP(address)) {
                    logger.warn(`[LocalNetwork] Client Mode: Invalid server address format '${address}'.`);
                    return;
                }
                if (!address.startsWith('ws://') && !address.startsWith('wss://')) {
                    address = `ws://${address}`;
                }
                if (!address.replace(/^wss?:\/\//, '').includes(':')) {
                    address = `${address}:${port}`;
                }
                await this.connectLocalClient(address, roomName);
                break;
            }

            case 'auto': {
                if (Platform.isMobile) {
                    logger.info('Mobile device (Auto Mode): Listening for Local Network Host...');
                    if (this.settings.discoveredLocalAddress) {
                        await this.connectLocalClient(this.settings.discoveredLocalAddress, roomName);
                    }
                    this.lanDiscoveryService.startListening();
                } else {
                    this.settings.discoveredLocalAddress = null;
                    logger.info('Desktop device (Auto Mode): Initiating LAN Discovery Leader Election...');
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
                break;
            }
        }
    }

    public async promoteToHost(roomName: string) {
        logger.info('Promoting self to Local Network Host...');
        this.isLocalHost = true;

        try {
            // Ensure no stale local connections before promoting
            await this.networkManager.getAdapter('local')?.disconnect();
            
            const targetPort = this.settings.localSyncPort || 3030;
            const ips = await this.plugin.localServer.getLocalIPs();
            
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
        await this.connectLocalClient(url, roomName);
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
        if (!this.settings.enableLocalSync || this.settings.localNetworkMode === 'off') return;

        // In client mode or server mode, we don't automatically flip election
        if (this.settings.localNetworkMode === 'client' || this.settings.localNetworkMode === 'server') return;

        // Don't flip-flop if we are already connected to this EXACT host
        if (!this.isLocalHost && this.settings.discoveredLocalAddress === `ws://${host.ip}:${host.port}`) {
            return;
        }

        if (this.isLocalHost) {
            const myId = this.loro.peerId;
            if (host.deviceId < myId) {
                logger.info(`[Split-Brain] Another host with lower deviceID detected. Stepping down.`);
                this.plugin.localServer.stopServer();
                this.lanDiscoveryService.stopBroadcasting();
                this.lanDiscoveryService.startListening();
                this.isLocalHost = false;

                this.loro.setLocalNetworkMetadata([], false);

                const roomName = this.settings.secretKey || 'default-room';
                await this.networkManager.getAdapter('local')?.disconnect();
                this.connectToDiscoveredHost(host, roomName);
            }
        } else if (!this.leaderElectionTimeout) {
            const url = `ws://${host.ip}:${host.port}`;
            if (this.settings.discoveredLocalAddress !== url) {
                logger.info(`[LeaderElection] New Host discovered via UDP: ${url}. Switching...`);
                const roomName = this.settings.secretKey || 'default-room';
                await this.networkManager.getAdapter('local')?.disconnect();
                this.connectToDiscoveredHost(host, roomName);
            }
        }
    }

    private async handleLostHost(host: DiscoveryPeerInfo) {
        if (!this.settings.enableLocalSync || this.settings.localNetworkMode !== 'auto') return;

        const hostUrl = `ws://${host.ip}:${host.port}`;
        if (!this.isLocalHost && this.settings.discoveredLocalAddress === hostUrl) {
            logger.info(`Host ${host.name} lost UDP heartbeat.`);
            await this.networkManager.getAdapter('local')?.disconnect();
            this.startElection();
        }
    }
}
