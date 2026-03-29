import { App, TFile, Notice } from 'obsidian';
import { logger } from './logger.service';
import { LoroService } from './loro.service';
import { P2PSettings } from '../settings';
import { S3SyncService } from './s3-sync.service';
import { LoroMap } from 'loro-crdt';

interface FileMetadata {
    hash: string;
    path: string; // Relative path in vault
    name: string;
    size: number;
    type: string;
    owners: string[]; // Loro Peer IDs that have this file
}

export class FileTransferService {
    private fileRegistry!: LoroMap;
    private transferAction: { [key: string]: any } = {}; // Map strategyId -> actions
    private pendingDownloads: Set<string> = new Set();
    private pathHashCache: Map<string, string> = new Map();
    
    // Track when we first saw a file to handle grace period for S3 fallback
    private firstSeenAt: Map<string, number> = new Map();

    constructor(
        private app: App,
        private loro: LoroService,
        private settings: P2PSettings,
        private s3Sync: S3SyncService
    ) {
    }

    initialize() {
        if (!this.loro.doc) return;
        this.fileRegistry = this.loro.doc.getMap('file-registry');

        // 0. Populate cache from existing registry
        for (const [hash, metadata] of (this.fileRegistry as any).entries()) {
            const meta = metadata as FileMetadata;
            this.pathHashCache.set(meta.path, hash);
        }

        // 1. Listen for metadata changes
        this.fileRegistry.subscribe((event) => {
            this.syncCacheAndCheckDownloads();
        });

        // 2. Listen for peer updates to retry the transfers
        this.loro.providerManager.onPeersUpdated(() => {
            this.syncCacheAndCheckDownloads();
        });

        // 3. Setup Trystero actions
        this.setupProviderActions();
    }

    private syncCacheAndCheckDownloads() {
        if (!this.fileRegistry) return;
        for (const [hash, metadata] of (this.fileRegistry as any).entries()) {
            const meta = metadata as FileMetadata;
            this.pathHashCache.set(meta.path, hash);
            this.checkAndDownload(meta);
        }
    }

    setupProviderActions() {
        const strategies = this.loro.providerManager.getStrategies();

        strategies.forEach((strategy: any) => {
            const strategyId = strategy.id;
            const provider = strategy.provider; // LoroProvider

            if (provider && provider.room) {
                if (!this.transferAction[strategyId]) {
                    try {
                        const room = provider.room;
                        const [sendRequest, getRequest] = room.makeAction('f-req');
                        const [sendChunk, getChunk] = room.makeAction('f-data');
                        const [sendComplete, getComplete] = room.makeAction('f-done');

                        this.transferAction[strategyId] = { sendRequest, sendChunk, sendComplete };

                        getRequest(async (hash: string, peerId: string) => {
                            this.handleFileRequest(hash, peerId, strategyId);
                        });

                        getChunk((data: Uint8Array, peerId: string, metadata: any) => {
                            this.handleFileChunk(data, peerId, metadata);
                        });

                        logger.info(`[FileTransfer] Setup actions for ${strategyId} strategy`);
                    } catch (e) {
                        logger.error(`[FileTransfer] Failed to setup actions for ${strategyId}`, e);
                    }
                }
            } else if (this.transferAction[strategyId]) {
                delete this.transferAction[strategyId];
            }
        });
    }

    async handleFileRequest(hash: string, peerId: string, strategyId: string) {
        const metadata = this.fileRegistry.get(hash) as FileMetadata;
        if (!metadata) return;

        const file = this.app.vault.getAbstractFileByPath(metadata.path);
        if (file instanceof TFile) {
            try {
                const arrayBuffer = await this.app.vault.readBinary(file);
                const buffer = new Uint8Array(arrayBuffer);

                const actions = this.transferAction[strategyId];
                if (actions) {
                    await actions.sendChunk(buffer, peerId, { hash });
                    logger.info(`[FileTransfer] Sent ${metadata.name} to ${peerId} via ${strategyId}`);
                }
            } catch (e) {
                logger.error(`[FileTransfer] Failed to read ${metadata.path}`, e);
            }
        }
    }

    async handleFileChunk(data: Uint8Array, peerId: string, metadata: any) {
        if (!metadata || !metadata.hash) return;
        const meta = this.fileRegistry.get(metadata.hash) as FileMetadata;
        if (!meta) return;

        try {
            await this.app.vault.adapter.writeBinary(meta.path, data.buffer as ArrayBuffer);
            new Notice(`Received file: ${meta.name}`);

            // Mark ourselves as owner
            const myId = this.loro.doc.peerIdStr;
            if (!meta.owners.includes(myId)) {
                meta.owners.push(myId);
                this.fileRegistry.set(meta.hash, meta);
                this.loro.doc.commit();
            }

            this.pendingDownloads.delete(meta.hash);
            this.firstSeenAt.delete(meta.hash);
        } catch (e) {
            logger.error(`[FileTransfer] Failed to write ${meta.path}`, e);
            this.pendingDownloads.delete(meta.hash);
        }
    }

    private checkAndDownload(metadata: FileMetadata) {
        if (this.app.vault.getAbstractFileByPath(metadata.path)) return;
        if (this.pendingDownloads.has(metadata.hash)) return;

        const myId = this.loro.doc.peerIdStr;
        if (metadata.owners.includes(myId)) return;

        // 1. Try WebRTC first
        for (const ownerId of metadata.owners) {
            const connection = this.loro.providerManager.getPeerProvider(ownerId);
            if (connection) {
                const { strategyId, peer } = connection;
                const actions = this.transferAction[strategyId];
                if (actions && peer.peerId) {
                    this.pendingDownloads.add(metadata.hash);
                    actions.sendRequest(metadata.hash, peer.peerId);
                    logger.info(`[FileTransfer] Requested ${metadata.name} from ${peer.name} (${ownerId}) via ${strategyId}`);
                    return;
                }
            }
        }

        // 2. Fallback to S3 with grace period
        if (this.settings.enableS3Sync && this.s3Sync) {
            if (!this.firstSeenAt.has(metadata.hash)) {
                this.firstSeenAt.set(metadata.hash, Date.now());
                return; // Wait for next sync or re-check
            }

            const elapsed = Date.now() - (this.firstSeenAt.get(metadata.hash) || 0);
            const gracePeriod = 10000; // 10 seconds

            if (elapsed > gracePeriod) {
                this.pendingDownloads.add(metadata.hash);
                logger.info(`[FileTransfer] WebRTC failed or timed out for ${metadata.name}. Falling back to S3.`);
                this.s3Sync.downloadAsset(metadata.hash).then((data) => {
                    if (data) {
                        this.handleFileChunk(data, 's3-system', { hash: metadata.hash });
                    } else {
                        this.pendingDownloads.delete(metadata.hash);
                    }
                }).catch(() => this.pendingDownloads.delete(metadata.hash));
            }
        }
    }

    async handleLocalFile(file: TFile) {
        if (file.extension === 'md') return;

        try {
            const arrayBuffer = await this.app.vault.readBinary(file);
            const hash = await this.computeHash(arrayBuffer);
            const myId = this.loro.doc.peerIdStr;

            const existing = this.fileRegistry.get(hash) as FileMetadata;
            if (existing) {
                if (!existing.owners.includes(myId)) {
                    existing.owners.push(myId);
                    this.fileRegistry.set(hash, existing);
                    this.loro.doc.commit();
                }
            } else {
                const metadata: FileMetadata = {
                    hash,
                    path: file.path,
                    name: file.name,
                    size: file.stat.size,
                    type: file.extension,
                    owners: [myId]
                };
                this.fileRegistry.set(hash, metadata);
                this.loro.doc.commit();
            }

            if (this.settings.enableS3Sync && this.s3Sync) {
                await this.s3Sync.uploadAsset(new Uint8Array(arrayBuffer), file.extension);
            }
        } catch (e) {
            logger.error(`[FileTransfer] Failed to process local file ${file.path}`, e);
        }
    }

    async handleLocalRename(file: TFile, oldPath: string) {
        const hash = this.pathHashCache.get(oldPath);
        if (hash) {
            this.pathHashCache.delete(oldPath);
        }
        await this.handleLocalFile(file);
    }

    async handleLocalDelete(file: TFile) {
        const hash = this.pathHashCache.get(file.path);
        if (hash) {
            const metadata = this.fileRegistry.get(hash) as FileMetadata;
            if (metadata) {
                const myId = this.loro.doc.peerIdStr;
                const index = metadata.owners.indexOf(myId);
                if (index > -1) {
                    metadata.owners.splice(index, 1);
                    if (metadata.owners.length === 0) {
                        this.fileRegistry.delete(hash);
                    } else {
                        this.fileRegistry.set(hash, metadata);
                    }
                    this.loro.doc.commit();
                }
            }
            this.pathHashCache.delete(file.path);
        }
    }

    debugState() {
        logger.info('--- FileTransferService State ---');
        logger.info('Loro PeerID:', this.loro.doc.peerIdStr);
        logger.info('Pending Downloads:', Array.from(this.pendingDownloads));
    }

    private async computeHash(buffer: ArrayBuffer): Promise<string> {
        const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    }
}
