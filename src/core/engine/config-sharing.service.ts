import { Notice } from 'obsidian';
import { P2PSettings } from '../../settings';
import { SecurityService } from '../../security';
import { logger } from '../../utils/logger';
import { LoroService } from './loro.service';
import { INetworkManager, INetworkAdapter } from '../interfaces/network';
import { TrysteroAdapter } from '../../adapters/network/trystero-adapter';

export class ConfigSharingService {
    private actions: { [key: string]: any } = {};

    constructor(
        private loro: LoroService,
        private networkManager: INetworkManager,
        private security: SecurityService,
        private settings: P2PSettings,
        private saveSettings: (settings: Partial<P2PSettings>) => Promise<void>
    ) { }

    setupProviderActions() {
        const adapters = this.networkManager.getAdapters();

        adapters.forEach((adapter: INetworkAdapter) => {
            const name = adapter.id;
            
            // Only Trystero-based adapters support these RPC actions easily via getRoom()
            if (adapter instanceof TrysteroAdapter) {
                const room = adapter.getRoom();

                if (room) {
                    if (!this.actions[name]) {
                        const [sendReq, getReq] = room.makeAction('req-cfg');
                        const [sendShare, getShare] = room.makeAction('share-cfg');

                        this.actions[name] = { sendReq, sendShare };

                        // Handle incoming requests for config
                        getReq(async (data: any, peerId: string) => {
                            logger.info(`[ConfigSharing] Received config request from ${peerId}`);
                            const confirmShare = confirm(`Peer ${peerId} is requesting your S3/Firebase/Redis configuration. Share encrypted config?`);
                            if (confirmShare) {
                                await this.sendConfig(peerId, name);
                            }
                        });

                        // Handle incoming shared config
                        getShare(async (encryptedData: string, peerId: string) => {
                            logger.info(`[ConfigSharing] Received shared config from ${peerId}`);
                            const decrypted = await this.security.decrypt(encryptedData);
                            if (decrypted) {
                                await this.applyConfig(decrypted);
                                new Notice(`✅ Configuration received and applied from ${peerId}`);
                            } else {
                                new Notice(`❌ Failed to decrypt configuration from ${peerId}. Check your Secret Key.`);
                            }
                        });

                        logger.info(`[ConfigSharing] Setup actions for ${name}`);
                    }
                } else if (this.actions[name]) {
                    delete this.actions[name];
                }
            }
        });
    }

    async requestConfig(peerId: string) {
        // Find which adapter has this peer
        const peers = this.networkManager.getPeers();
        const peer = peers.find(p => p.peerId === peerId);
        
        if (peer) {
            const adapterId = peer.adapterId;
            if (this.actions[adapterId]) {
                new Notice(`Requesting configuration from peer...`);
                this.actions[adapterId].sendReq(true, peer.peerId);
                return;
            }
        }
        new Notice(`Peer not reachable for config sharing.`);
    }

    async shareConfig(peerId: string) {
        const peers = this.networkManager.getPeers();
        const peer = peers.find(p => p.peerId === peerId);

        if (peer) {
            const adapterId = peer.adapterId;
            if (this.actions[adapterId]) {
                await this.sendConfig(peer.peerId || null, adapterId);
                return;
            }
        }
        new Notice(`Peer not reachable for config sharing.`);
    }


    private async sendConfig(peerId: string | null, providerName: string) {
        const sensitiveKeys: (keyof P2PSettings)[] = [
            'mailboxBackend',
            'firebaseApiKey', 'firebaseProjectId', 'firebaseAppId', 'firebaseAuthDomain',
            'redisUrl', 'redisToken',
            'enableS3Sync', 's3Endpoint', 's3Region', 's3AccessKeyId', 's3SecretAccessKey', 's3BucketName',
            'enableHumanReadableSnapshots', 'snapshotIntervalMinutes'
        ];

        const payload: Partial<P2PSettings> = {};
        sensitiveKeys.forEach(key => {
            // @ts-ignore
            payload[key] = this.settings[key];
        });

        const encrypted = await this.security.encrypt(payload);
        if (this.actions[providerName]) {
            this.actions[providerName].sendShare(encrypted, peerId);
            new Notice(`Configuration shared encrypted.`);
        }
    }

    private async applyConfig(config: Partial<P2PSettings>) {
        await this.saveSettings(config);
    }
}
