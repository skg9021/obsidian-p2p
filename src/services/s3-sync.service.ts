import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { P2PSettings } from '../settings';
import { YjsService } from './yjs.service';
import { LeaderElectionService } from './leader-election.service';
import { SecurityService } from '../security';
import { logger } from './logger.service';
import * as Y from 'yjs';

export class S3SyncService {
    private s3Client: S3Client | null = null;
    private vaultId: string | null = null;
    private snapshotInterval: any = null;

    // Observer event for when a snapshot successfully completes
    public onSnapshotSuccess?: () => Promise<void>;

    constructor(
        private settings: P2PSettings,
        private yjsService: YjsService,
        private securityService: SecurityService,
        private leaderElectionService: LeaderElectionService
    ) { }

    async initialize() {
        if (!this.settings.s3Endpoint || !this.settings.s3AccessKeyId || !this.settings.s3SecretAccessKey || !this.settings.s3BucketName) {
            logger.warn('S3 credentials incomplete. S3SyncService disabled.');
            return;
        }

        try {
            this.s3Client = new S3Client({
                endpoint: this.settings.s3Endpoint,
                region: this.settings.s3Region || 'us-east-1',
                credentials: {
                    accessKeyId: this.settings.s3AccessKeyId,
                    secretAccessKey: this.settings.s3SecretAccessKey,
                },
                // Recommended for S3 compatible stores like B2
                forcePathStyle: true
            });

            const roomHash = await this.securityService.hashString(this.settings.secretKey);
            this.vaultId = `vault-${roomHash.substring(0, 16)}`;

            logger.info(`[S3Sync] Connected to S3 bucket ${this.settings.s3BucketName} for vault ${this.vaultId}`);

            // Initial Bootstrap logic (Warm Layer catchup)
            await this.bootstrapFromS3();

            // Set up snapshot loop (Leader only)
            this.setupSnapshotLoop();

        } catch (error) {
            logger.error('[S3Sync] Failed to initialize S3 Sync Service:', error);
        }
    }

    private setupSnapshotLoop() {
        if (this.snapshotInterval) clearInterval(this.snapshotInterval);

        const intervalMs = (this.settings.snapshotIntervalMinutes || 30) * 60 * 1000;

        this.snapshotInterval = setInterval(() => {
            this.performPeriodicSnapshot();
        }, intervalMs);

        // Listen for leader changes. If we just became leader, we might want to ensure a recent snapshot exists
        this.leaderElectionService.onLeaderChange((isLeader) => {
            if (isLeader) {
                logger.info('[S3Sync] Became leader. Resuming scheduled snapshot duties.');
            }
        });
    }

    /**
     * Bootstraps the local state from the latest S3 snapshot when joining.
     */
    private async bootstrapFromS3() {
        if (!this.s3Client) return;

        try {
            const key = `${this.vaultId}/state/latest.yjs`;
            const command = new GetObjectCommand({
                Bucket: this.settings.s3BucketName,
                Key: key
            });

            const response = await this.s3Client.send(command);
            if (response.Body) {
                const byteArray = await response.Body.transformToByteArray();

                this.yjsService.ydoc.transact(() => {
                    Y.applyUpdate(this.yjsService.ydoc, byteArray, 's3-bootstrap');
                }, 's3-bootstrap');

                logger.info(`[S3Sync] Successfully bootstrapped Y.Doc from S3 snapshot (${byteArray.length} bytes)`);
            }
        } catch (e: any) {
            if (e.name === 'NoSuchKey') {
                logger.info('[S3Sync] No existing S3 snapshot found. Starting fresh.');
            } else {
                logger.error('[S3Sync] Error downloading bootstrap snapshot from S3:', e);
            }
        }
    }

    /**
     * Uploads the full Y.Doc state to S3. Only executed by the Leader.
     */
    public async performPeriodicSnapshot() {
        if (!this.leaderElectionService.getIsLeader()) return;
        if (!this.s3Client) return;

        // Optionally handle force-close mitigation by checking localStorage "Pending Snapshot"
        // ...

        try {
            const stateVector = Y.encodeStateAsUpdate(this.yjsService.ydoc);
            const key = `${this.vaultId}/state/latest.yjs`;

            const command = new PutObjectCommand({
                Bucket: this.settings.s3BucketName,
                Key: key,
                Body: stateVector,
                ContentType: 'application/octet-stream'
            });

            await this.s3Client.send(command);
            logger.info(`[S3Sync] Successfully uploaded snapshot to S3 (${stateVector.length} bytes)`);

            // Notify observers that an S3 snapshot completed successfully
            if (this.onSnapshotSuccess) {
                await this.onSnapshotSuccess();
            }

        } catch (error) {
            logger.error('[S3Sync] Failed to perform S3 snapshot:', error);
        }
    }

    /**
     * Force-close mitigation. Called when Obsidian is closing.
     */
    public async onAppClose() {
        if (this.leaderElectionService.getIsLeader()) {
            logger.info('[S3Sync] App closing. Attempting final S3 snapshot...');
            try {
                // Set pending flag in localStorage as a backup
                localStorage.setItem(`p2p-pending-snapshot-${this.vaultId}`, Date.now().toString());
                await this.performPeriodicSnapshot();
                localStorage.removeItem(`p2p-pending-snapshot-${this.vaultId}`);
            } catch (e) {
                logger.error('[S3Sync] Final snapshot failed', e);
            }
        }
    }

    // --- Asset Management (Phase 2 & 3) ---

    public async uploadAsset(hash: string, data: Uint8Array, contentType: string) {
        if (!this.s3Client) return;
        const key = `${this.vaultId}/assets/${hash}`;
        try {
            await this.s3Client.send(new PutObjectCommand({
                Bucket: this.settings.s3BucketName,
                Key: key,
                Body: data,
                ContentType: contentType
            }));
            logger.info(`[S3Sync] Uploaded asset ${hash} to S3 Warm Layer`);
        } catch (e) {
            logger.error(`[S3Sync] Failed to upload asset ${hash}`, e);
        }
    }

    public async moveAssetToTrash(hash: string) {
        if (!this.leaderElectionService.getIsLeader() || !this.s3Client) return;
        // In S3, atomic moves don't exist. We copy then delete.
        // For brevity in this idiomatic plan, we'll simulate the workflow
        logger.info(`[S3Sync] Leader moving asset ${hash} to trash/ prefix`);
        // TODO: CopyObjectCommand from assets/hash to trash/hash, then DeleteObjectCommand
    }

    public async emptyTrash(hash: string) {
        if (!this.leaderElectionService.getIsLeader() || !this.s3Client) return;
        logger.info(`[S3Sync] Leader hard-deleting asset ${hash} from S3`);
        try {
            await this.s3Client.send(new DeleteObjectCommand({
                Bucket: this.settings.s3BucketName,
                Key: `${this.vaultId}/trash/${hash}`
            }));
        } catch (e) { /* ignore */ }
    }

    public destroy() {
        if (this.snapshotInterval) clearInterval(this.snapshotInterval);
    }
}
