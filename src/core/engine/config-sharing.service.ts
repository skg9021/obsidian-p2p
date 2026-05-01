import { Notice } from 'obsidian';
import { P2PSettings } from '../../settings';
import { SecurityService } from '../../security';
import { logger } from '../../utils/logger';
import { LoroService } from './loro.service';
import { ProviderManager } from './provider-manager.service';

export class ConfigSharingService {
    private actions: { [key: string]: any } = {};

    constructor(
        private loro: LoroService,
        private providerManager: ProviderManager,
        private security: SecurityService,
        private settings: P2PSettings,
        private saveSettings: (settings: Partial<P2PSettings>) => Promise<void>
    ) { }

    setupProviderActions() {
        const strategies = this.providerManager.getStrategies();

        strategies.forEach((strategy: any) => {
            const provider = strategy.getUnderlyingProvider() as any;
            const name = strategy.id;

            if (provider && provider.room) {
                if (!this.actions[name]) {
                    const room = provider.room;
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

    async requestConfig(peerId: string) {
        // Find which provider has this peer
        const provider = this.providerManager.getPeerProvider(peerId) as any;
        
        if (provider) {
            const strategyId = provider.options.roomName.startsWith('lan-') ? 'local' : 'mqtt';
            if (this.actions[strategyId]) {
                new Notice(`Requesting configuration from peer...`);
                this.actions[strategyId].sendReq(true, peerId);
                return;
            }
        }
        new Notice(`Peer not reachable for config sharing.`);
    }

    async shareConfig(peerId: string) {
        const provider = this.providerManager.getPeerProvider(peerId) as any;

        if (provider) {
            const strategyId = provider.options.roomName.startsWith('lan-') ? 'local' : 'mqtt';
            if (this.actions[strategyId]) {
                await this.sendConfig(peerId, strategyId);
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
