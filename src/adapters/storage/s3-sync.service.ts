import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, CopyObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { P2PSettings } from '../../settings';
import { LoroService } from '../../core/engine/loro.service';
import { LeaderElectionService } from '../../core/engine/leader-election.service';
import { SecurityService } from '../../security';
import { logger } from '../../utils/logger';
import { ObsidianHttpHandler } from '../../utils/obsidian-http-handler';
import { LoroText } from 'loro-crdt';
import { LoroIdentityManager } from '../../core/engine/loro-identity-manager';

const safeLocalStorage = {
    getItem(key: string): string | null {
        try {
            return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
        } catch {
            return null;
        }
    },
    setItem(key: string, value: string): void {
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(key, value);
            }
        } catch {
            // ignore
        }
    },
    removeItem(key: string): void {
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.removeItem(key);
            }
        } catch {
            // ignore
        }
    }
};

export class S3SyncService {
    private s3Client: S3Client | null = null;
    private vaultId: string | null = null;
    private snapshotInterval: any = null;
    private lastUploadedHash: string | null = null;

    // Observer event for when a snapshot successfully completes
    public onSnapshotSuccess?: () => Promise<void>;

    constructor(
        private settings: P2PSettings,
        private loroService: LoroService,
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
                forcePathStyle: true,
                requestHandler: new ObsidianHttpHandler() as any
            });

            const roomHash = await this.securityService.hashString(this.settings.secretKey);
            this.vaultId = `vault-${roomHash.substring(0, 16)}`;

            logger.info(`[S3Sync] Connected to S3 bucket ${this.settings.s3BucketName} for vault ${this.vaultId}`);

            // Check for a pending snapshot from a previous interrupted close
            await this.retryPendingSnapshot();

            // Initial Bootstrap logic (Warm Layer catchup)
            await this.bootstrapFromS3();

            this.lastUploadedHash = safeLocalStorage.getItem(`p2p-s3-last-hash-${this.vaultId}`);

            // Set up snapshot loop (Leader only)
            this.setupSnapshotLoop();

        } catch (error) {
            logger.error('[S3Sync] Failed to initialize S3 Sync Service:', error);
        }
    }

    /**
     * Hot-reloads the S3 Sync Service with new settings without requiring An Obsidian restart.
     */
    public async reconfigure() {
        if (this.snapshotInterval) {
            clearInterval(this.snapshotInterval);
            this.snapshotInterval = null;
        }

        if (this.settings.enableS3Sync) {
            await this.initialize();
        } else {
            this.s3Client = null;
            logger.info('[S3Sync] S3 Sync Service disabled via settings.');
        }
    }

    private setupSnapshotLoop() {
        if (this.snapshotInterval) clearInterval(this.snapshotInterval);

        const intervalMs = (this.settings.snapshotIntervalMinutes || 30) * 60 * 1000;

        this.snapshotInterval = setInterval(() => {
            this.performPeriodicSnapshot();
        }, intervalMs);

        this.leaderElectionService.onLeaderChange((isLeader) => {
            if (isLeader) {
                logger.info('[S3Sync] Became leader. Resuming scheduled snapshot duties.');
            }
        });
    }

    // ─── Bootstrap ───────────────────────────────────────────────

    /**
     * Bootstraps the local state from the latest S3 snapshot when joining.
     */
    private async bootstrapFromS3() {
        if (!this.s3Client) return;

        try {
            const key = `${this.vaultId}/state/latest.loro`;
            const command = new GetObjectCommand({
                Bucket: this.settings.s3BucketName,
                Key: key
            });

            const response = await this.s3Client.send(command);
            if (response.Body) {
                const byteArray = await response.Body.transformToByteArray();

                this.loroService.doc.import(byteArray);

                // Store the last_purge_checkpoint (timestamp of last S3 snapshot we consumed)
                safeLocalStorage.setItem(
                    `p2p-s3-checkpoint-${this.vaultId}`,
                    (response.LastModified?.getTime() || Date.now()).toString()
                );

                const hash = await this.hashAsset(byteArray);
                this.lastUploadedHash = hash;
                safeLocalStorage.setItem(`p2p-s3-last-hash-${this.vaultId}`, hash);

                logger.info(`[S3Sync] Successfully bootstrapped Loro Doc from S3 snapshot (${byteArray.length} bytes, hash: ${hash.substring(0, 8)})`);
            }
        } catch (e: any) {
            if (e.name === 'NoSuchKey') {
                logger.info('[S3Sync] No existing S3 snapshot found. Starting fresh.');
            } else {
                logger.error('[S3Sync] Error downloading bootstrap snapshot from S3:', e);
            }
        }
    }

    // ─── Snapshotting ────────────────────────────────────────────

    /**
     * Check for a pending snapshot flag from a previous interrupted close.
     * If found, retry the snapshot immediately.
     */
    private async retryPendingSnapshot() {
        if (!this.vaultId) return;

        const pendingKey = `p2p-pending-snapshot-${this.vaultId}`;
        const pendingTimestamp = safeLocalStorage.getItem(pendingKey);

        if (pendingTimestamp) {
            const age = Date.now() - parseInt(pendingTimestamp, 10);
            logger.warn(`[S3Sync] Found pending snapshot from ${Math.round(age / 1000)}s ago. Retrying...`);
            safeLocalStorage.removeItem(pendingKey);

            // Perform the snapshot now (even if not leader — the flag was set when we WERE leader)
            try {
                const snapshot = this.loroService.exportSnapshot();
                const key = `${this.vaultId}/state/latest.loro`;

                await this.s3Client!.send(new PutObjectCommand({
                    Bucket: this.settings.s3BucketName,
                    Key: key,
                    Body: snapshot,
                    ContentType: 'application/octet-stream'
                }));

                const hash = await this.hashAsset(snapshot);
                this.lastUploadedHash = hash;
                safeLocalStorage.setItem(`p2p-s3-last-hash-${this.vaultId}`, hash);

                logger.info(`[S3Sync] Pending snapshot retry succeeded (${snapshot.length} bytes, hash: ${hash.substring(0, 8)})`);
            } catch (error) {
                logger.error('[S3Sync] Pending snapshot retry failed:', error);
            }
        }
    }

    /**
     * Uploads the full Loro Doc state to S3. Only executed by the Leader unless force=true.
     */
    public async performPeriodicSnapshot(force = false) {
        const isLeader = this.leaderElectionService.getIsLeader();

        if (force || isLeader) {
            if (!this.s3Client) throw new Error('S3 client is not initialized.');

            try {
                const snapshot = this.loroService.exportSnapshot();
                const currentHash = await this.hashAsset(snapshot);

                if (force || currentHash !== this.lastUploadedHash) {
                    const key = `${this.vaultId}/state/latest.loro`;

                    const command = new PutObjectCommand({
                        Bucket: this.settings.s3BucketName,
                        Key: key,
                        Body: snapshot,
                        ContentType: 'application/octet-stream'
                    });

                    await this.s3Client.send(command);

                    // Update the checkpoint timestamp and hash
                    this.lastUploadedHash = currentHash;
                    safeLocalStorage.setItem(`p2p-s3-checkpoint-${this.vaultId}`, Date.now().toString());
                    safeLocalStorage.setItem(`p2p-s3-last-hash-${this.vaultId}`, currentHash);

                    logger.info(`[S3Sync] Successfully uploaded snapshot to S3 (${snapshot.length} bytes, hash: ${currentHash.substring(0, 8)})`);

                    // Notify observers that an S3 snapshot completed successfully
                    if (this.onSnapshotSuccess) {
                        await this.onSnapshotSuccess();
                    }
                } else {
                    logger.info('[S3Sync] No changes detected in Loro Doc state since last snapshot. Skipping upload.');
                }
            } catch (error) {
                logger.error('[S3Sync] Failed to perform S3 snapshot:', error);
            }
        }

        // Perform human-readable snapshot if enabled (all peers do this, bypassing leadership gate)
        if (this.settings.enableHumanReadableSnapshots) {
            await this.performHumanReadableSnapshot();
        }
    }

    /**
     * Gets the current client's Loro Peer ID.
     */
    public getPeerId(): string {
        const peerId = this.loroService?.peerId || this.loroService?.peerIdStr;
        if (peerId) return peerId;

        try {
            const id = LoroIdentityManager.getOrCreatePeerId();
            if (id) return id;
        } catch {
            // ignore
        }

        return 'mock-peer-id';
    }

    /**
     * Uploads the current content of all markdown files to a human-readable prefix in S3.
     * Only uploads files that have changed since the last successful upload for that path.
     */
    public async performHumanReadableSnapshot() {
        if (!this.s3Client || !this.vaultId) return;

        const peerId = this.getPeerId();
        if (!peerId) {
            logger.error('[S3Sync] Cannot perform human-readable snapshot: Loro Peer ID is not available.');
            return;
        }

        logger.info(`[S3Sync] Performing optimized human-readable snapshot for peer ${peerId}...`);

        try {
            const nodePaths = this.loroService.getAllNodePaths();
            const paths = Array.from(nodePaths.keys());
            let uploadCount = 0;
            let skipCount = 0;

            for (const path of paths) {
                const nodeId = nodePaths.get(path as string);
                if (!nodeId) continue;
                
                const meta = this.loroService.syncableDoc.getMetadata(nodeId);
                if (!meta) continue;
                if (meta.type !== 'file') continue;

                // Only Markdown/text files are snapshotted in the human-readable prefix
                const isMarkdown = path.toLowerCase().endsWith('.md');
                if (!isMarkdown) continue;

                const content = await this.loroService.syncableDoc.getText(nodeId);
                const currentHash = await this.securityService.hashString(content);
                
                // Using a dedicated Loro map for tracking uploaded hashes
                const hashesMap = this.loroService.doc.getMap('s3-snapshot-hashes');
                const lastUploadedHash = hashesMap.get(path as string) as string;

                if (currentHash === lastUploadedHash) {
                    skipCount++;
                    continue;
                }

                const key = `${this.vaultId}/peers/${peerId}/${path}`;

                await this.s3Client.send(new PutObjectCommand({
                    Bucket: this.settings.s3BucketName,
                    Key: key,
                    Body: content,
                    ContentType: 'text/markdown'
                }));

                // Update the shared hash map after successful upload
                hashesMap.set(path as string, currentHash);
                uploadCount++;
            }
            logger.info(`[S3Sync] Optimized human-readable snapshot complete. Uploaded: ${uploadCount}, Skipped: ${skipCount}`);
        } catch (error) {
            logger.error('[S3Sync] Human-readable snapshot failed:', error);
        }
    }

    /**
     * Force-close mitigation. Called when Obsidian is closing.
     */
    public async onAppClose() {
        logger.info('[S3Sync] App closing. Attempting final S3 snapshot...');
        const isLeader = this.leaderElectionService.getIsLeader();
        try {
            if (isLeader) {
                safeLocalStorage.setItem(`p2p-pending-snapshot-${this.vaultId}`, Date.now().toString());
            }
            await this.performPeriodicSnapshot();
            if (isLeader) {
                safeLocalStorage.removeItem(`p2p-pending-snapshot-${this.vaultId}`);
            }
        } catch (e) {
            logger.error('[S3Sync] Final snapshot failed', e);
        }
    }

    // ─── Asset Management (CAS) ─────────────────────────────────

    /**
     * Compute SHA-256 hash of binary data for Content-Addressable Storage.
     */
    public async hashAsset(data: Uint8Array): Promise<string> {
        // cast to any to satisfy TS DOM types vs NodeJS types mismatch
        const hashBuffer = await crypto.subtle.digest('SHA-256', data as any);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    }

    /**
     * Upload an asset to S3 using its SHA-256 hash as the key (CAS).
     * Skips upload if the key already exists (deduplication).
     */
    public async uploadAsset(data: Uint8Array, contentType: string): Promise<string | null> {
        if (!this.s3Client) return null;

        const hash = await this.hashAsset(data);
        const key = `${this.vaultId}/assets/${hash}`;

        try {
            // Check if asset already exists (dedup)
            try {
                await this.s3Client.send(new GetObjectCommand({
                    Bucket: this.settings.s3BucketName,
                    Key: key,
                }));
                logger.debug(`[S3Sync] Asset ${hash} already exists (CAS dedup)`);
                return hash;
            } catch (e: any) {
                if (e.name !== 'NoSuchKey') throw e;
                // Asset doesn't exist, proceed with upload
            }

            await this.s3Client.send(new PutObjectCommand({
                Bucket: this.settings.s3BucketName,
                Key: key,
                Body: data,
                ContentType: contentType
            }));
            logger.info(`[S3Sync] Uploaded asset ${hash} to S3 (CAS, ${data.length} bytes)`);
            return hash;
        } catch (e) {
            logger.error(`[S3Sync] Failed to upload asset ${hash}`, e);
            return null;
        }
    }

    /**
     * Download an asset by its CAS hash.
     */
    public async downloadAsset(hash: string): Promise<Uint8Array | null> {
        if (!this.s3Client) return null;

        try {
            const response = await this.s3Client.send(new GetObjectCommand({
                Bucket: this.settings.s3BucketName,
                Key: `${this.vaultId}/assets/${hash}`,
            }));
            if (response.Body) {
                return await response.Body.transformToByteArray();
            }
            return null;
        } catch (e) {
            logger.error(`[S3Sync] Failed to download asset ${hash}`, e);
            return null;
        }
    }

    /**
     * Move an asset from assets/ to trash/ (Leader-only).
     * S3 doesn't support atomic moves, so we CopyObject then DeleteObject.
     */
    public async moveAssetToTrash(hash: string) {
        if (!this.leaderElectionService.getIsLeader() || !this.s3Client) return;

        const sourceKey = `${this.vaultId}/assets/${hash}`;
        const trashKey = `${this.vaultId}/trash/${hash}`;

        try {
            // Step 1: Copy to trash/
            await this.s3Client.send(new CopyObjectCommand({
                Bucket: this.settings.s3BucketName,
                CopySource: `${this.settings.s3BucketName}/${sourceKey}`,
                Key: trashKey,
            }));

            // Step 2: Delete from assets/
            await this.s3Client.send(new DeleteObjectCommand({
                Bucket: this.settings.s3BucketName,
                Key: sourceKey,
            }));

            logger.info(`[S3Sync] Leader moved asset ${hash} from assets/ to trash/`);
        } catch (e) {
            logger.error(`[S3Sync] Failed to move asset ${hash} to trash`, e);
        }
    }

    /**
     * Hard-delete an asset from the trash (Leader-only).
     */
    public async emptyTrash(hash: string) {
        if (!this.leaderElectionService.getIsLeader() || !this.s3Client) return;
        logger.info(`[S3Sync] Leader hard-deleting asset ${hash} from S3 trash`);
        try {
            await this.s3Client.send(new DeleteObjectCommand({
                Bucket: this.settings.s3BucketName,
                Key: `${this.vaultId}/trash/${hash}`
            }));
        } catch (e) {
            logger.error(`[S3Sync] Failed to hard-delete asset ${hash}`, e);
        }
    }

    /**
     * Periodic orphan scrubbing: find assets in S3 that are not referenced
     * by any Loro Doc file entry and move them to trash (Leader-only).
     */
    public async scrubOrphanedAssets() {
        if (!this.leaderElectionService.getIsLeader() || !this.s3Client) return;

        try {
            // List all assets in S3
            const listResponse = await this.s3Client.send(new ListObjectsV2Command({
                Bucket: this.settings.s3BucketName,
                Prefix: `${this.vaultId}/assets/`,
            }));

            if (!listResponse.Contents || listResponse.Contents.length === 0) return;

            // Get all asset hashes referenced in the Loro Doc
            const referencedHashes = new Set<string>();
            const nodePaths = this.loroService.getAllNodePaths();
            
            for (const [path, nodeId] of nodePaths.entries()) {
                const meta = this.loroService.syncableDoc.getMetadata(nodeId);
                if (!meta) continue;
                
                // 1. Check direct tree node hash (for binary files)
                if (meta.hash) referencedHashes.add(meta.hash);

                // 2. Check inline content references (e.g. for markdown images)
                if (meta.type === 'file' && path.toLowerCase().endsWith('.md')) {
                    const text = await this.loroService.syncableDoc.getText(nodeId);
                    const hashMatches = text.matchAll(/assets\/([a-f0-9]{64})/g);
                    for (const match of hashMatches) {
                        referencedHashes.add(match[1]);
                    }
                }
            }

            // Find orphans
            let orphanCount = 0;
            for (const obj of listResponse.Contents) {
                const key = obj.Key || '';
                const hash = key.split('/').pop() || '';
                if (hash && !referencedHashes.has(hash)) {
                    await this.moveAssetToTrash(hash);
                    orphanCount++;
                }
            }

            if (orphanCount > 0) {
                logger.info(`[S3Sync] Scrubbed ${orphanCount} orphaned assets`);
            }
        } catch (e) {
            logger.error('[S3Sync] Orphan scrubbing failed:', e);
        }
    }

    /**
     * Test the connection and permissions to the S3 bucket.
     */
    public async testConnection(): Promise<boolean> {
        if (!this.s3Client) {
            throw new Error('S3 client is not initialized. Please check your credentials and Enable S3 Sync.');
        }

        try {
            const command = new ListObjectsV2Command({
                Bucket: this.settings.s3BucketName,
                MaxKeys: 1
            });
            await this.s3Client.send(command);
            return true;
        } catch (error: any) {
            throw new Error(`S3 connection failed: ${error.message}`);
        }
    }

    public destroy() {
        if (this.snapshotInterval) clearInterval(this.snapshotInterval);
    }
}
