import { Notice } from 'obsidian';
import { P2PSettings } from '../settings';
import { SecurityService } from '../security';
import { logger } from './logger.service';
import { YjsService } from './yjs.service';

export class ConfigSharingService {
    private actions: { [key: string]: any } = {};

    constructor(
        private yjs: YjsService,
        private security: SecurityService,
        private settings: P2PSettings,
        private saveSettings: (settings: Partial<P2PSettings>) => Promise<void>
    ) { }

    setupProviderActions() {
        const strategies = this.yjs.providerManager.getStrategies();

        strategies.forEach((strategy) => {
            const provider = strategy.getUnderlyingProvider();
            const name = strategy.id;

            if (provider && provider.trystero) {
                if (!this.actions[name]) {
                    const room = provider.trystero;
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
        });
    }

    async requestConfig(peerClientId: number) {
        const providerName = this.yjs.getClientProvider(peerClientId);
        const peerId = this.yjs.getClientIdPeerId(peerClientId);
        logger.debug(`[ConfigSharing] requestConfig for client ${peerClientId}, resolved provider: ${providerName}, peerId: ${peerId}. Available actions: ${Object.keys(this.actions).join(', ')}`);

        if (providerName && this.actions[providerName]) {
            new Notice(`Requesting configuration from peer...`);
            this.actions[providerName].sendReq(true, peerId); // Send to specific peer if found
        } else {
            new Notice(`Peer not reachable for config sharing.`);
        }
    }

    async shareConfig(peerClientId: number) {
        const providerName = this.yjs.getClientProvider(peerClientId);
        logger.debug(`[ConfigSharing] shareConfig for client ${peerClientId}, resolved provider: ${providerName}. Available actions: ${Object.keys(this.actions).join(', ')}`);

        if (providerName && this.actions[providerName]) {
            // Find the remote peer ID from clientID
            const peerId = this.yjs.getClientIdPeerId(peerClientId);
            await this.sendConfig(peerId, providerName);
        } else {
            new Notice(`Peer not reachable for config sharing.`);
        }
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
