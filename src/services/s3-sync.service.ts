import { App, Notice, debounce } from 'obsidian';
import * as Y from 'yjs';
import { AwsClient } from 'aws4fetch';
import { P2PSettings } from '../settings';
import { logger } from './logger.service';

export class S3SyncService {
    private awsClient: AwsClient | null = null;
    private syncInterval: any = null;

    constructor(
        private app: App,
        private settings: P2PSettings,
        private ydoc: Y.Doc
    ) {
        this.initializeAwsClient();

        // Listen for document updates to trigger saves
        this.ydoc.on('update', () => {
            if (this.settings.enableS3Backup && this.settings.s3BackupFrequency === 'on_save') {
                this.uploadToS3Debounced();
            }
        });
    }

    private initializeAwsClient() {
        if (!this.settings.enableS3Backup) {
            this.awsClient = null;
            return;
        }

        if (!this.settings.s3AccessKeyId || !this.settings.s3SecretAccessKey || !this.settings.s3BucketName) {
            logger.warn('S3 Backup is enabled but credentials or bucket name are missing.');
            this.awsClient = null;
            return;
        }

        this.awsClient = new AwsClient({
            accessKeyId: this.settings.s3AccessKeyId,
            secretAccessKey: this.settings.s3SecretAccessKey,
            region: this.settings.s3Region || 'us-east-1',
        });
        logger.info('AWS S3 Client initialized for backups');
    }

    private getObjectUrl(): string {
        const endpoint = this.settings.s3Endpoint ? this.settings.s3Endpoint.replace(/\/$/, '') : `https://s3.${this.settings.s3Region || 'us-east-1'}.amazonaws.com`;
        const bucket = this.settings.s3BucketName;
        const key = this.settings.s3ObjectKeyPrefix || 'obsidian-p2p-backup.bin';

        // Many S3 compatible APIs support Path-style (endpoint/bucket/key) 
        // Virtual-hosted style (bucket.endpoint/key) is AWS default, but path-style is safer for generic endpoints 
        // unless the user specified the full virtual-hosted endpoint. Let's assume path style if a custom endpoint
        // is used or virtual hosted if default AWS is used.
        if (endpoint.includes('amazonaws.com') && !endpoint.includes('s3.amazonaws.com')) {
            return `https://${bucket}.s3.${this.settings.s3Region || 'us-east-1'}.amazonaws.com/${key}`;
        }
        return `${endpoint}/${bucket}/${key}`;
    }

    public async fetchInitialState() {
        if (!this.awsClient || !this.settings.enableS3Backup) return;

        if (!navigator.onLine) {
            logger.info('Device is offline. Skipping initial S3 backup fetch.');
            return;
        }

        try {
            logger.info('Fetching initial Yjs backup from S3...');
            const url = this.getObjectUrl();
            const response = await this.awsClient.fetch(url, { method: 'GET' });

            if (response.status === 404) {
                logger.info('No existing S3 backup found. A new one will be created.');
                return;
            }

            if (!response.ok) {
                throw new Error(`Failed to fetch from S3: ${response.status} ${response.statusText}`);
            }

            const buffer = await response.arrayBuffer();
            const update = new Uint8Array(buffer);

            // Apply fetched CRDT history to our local instance
            Y.applyUpdate(this.ydoc, update);
            logger.info(`Successfully applied S3 backup (${update.byteLength} bytes).`);
            new Notice('Successfully loaded P2P Backup from S3');

        } catch (error) {
            if (error instanceof TypeError && error.message.includes('Failed to fetch')) {
                logger.trace('Network error during S3 backup fetch (likely offline).', error.message);
                // Fail silently for network issues so we don't spam the user
            } else {
                logger.error('Error fetching S3 Backup:', error);
                new Notice('Failed to load P2P Backup from S3. Check console.');
            }
        }
    }

    public async uploadToS3() {
        if (!this.awsClient || !this.settings.enableS3Backup) return;

        if (!navigator.onLine) {
            logger.trace('Device is offline. Skipping S3 backup upload.');
            return;
        }

        try {
            logger.trace('Uploading Yjs backup to S3...');

            // Encode the full history
            const state = Y.encodeStateAsUpdate(this.ydoc);
            const url = this.getObjectUrl();

            const response = await this.awsClient.fetch(url, {
                method: 'PUT',
                body: state as any,
                headers: {
                    'Content-Type': 'application/octet-stream'
                }
            });

            if (!response.ok) {
                throw new Error(`Failed to upload to S3: ${response.status} ${response.statusText}`);
            }

            logger.info(`Successfully uploaded S3 backup (${state.byteLength} bytes).`);

        } catch (error) {
            if (error instanceof TypeError && error.message.includes('Failed to fetch')) {
                // This usually happens when the network went down during the fetch
                logger.trace('Network error during S3 backup upload (likely offline).', error.message);
            } else {
                logger.error('Error uploading S3 Backup:', error);
            }
        }
    }

    public uploadToS3Debounced = debounce(() => this.uploadToS3(), 5000, true);

    public updateFrequency() {
        // Clear existing interval
        if (this.syncInterval) {
            clearInterval(this.syncInterval);
            this.syncInterval = null;
        }

        this.initializeAwsClient();

        if (!this.settings.enableS3Backup) return;

        const freq = this.settings.s3BackupFrequency;
        let ms = 0;

        if (freq === '5min') ms = 5 * 60 * 1000;
        else if (freq === '10min') ms = 10 * 60 * 1000;

        if (ms > 0) {
            logger.info(`Scheduled S3 backup every ${ms}ms`);
            this.syncInterval = setInterval(() => {
                this.uploadToS3();
            }, ms);
        }
    }

    public destroy() {
        if (this.syncInterval) {
            clearInterval(this.syncInterval);
        }
    }
}
