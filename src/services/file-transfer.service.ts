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
    private transferAction: { [key: string]: any } = {}; // Map provider -> actions
    private pendingDownloads: Set<string> = new Set();
    private pathHashCache: Map<string, string> = new Map();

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
            // Loro events are batched. We can just re-scan or handle diffs.
            // For file registry, simplest is to re-sync cache and check downloads.
            // But let's try to be efficient if possible.
            this.syncCacheAndCheckDownloads();
        });

        // 2. Setup Trystero actions
        this.setupProviderActions();
    }

    private syncCacheAndCheckDownloads() {
        for (const [hash, metadata] of (this.fileRegistry as any).entries()) {
            const meta = metadata as FileMetadata;
            this.pathHashCache.set(meta.path, hash);
            this.checkAndDownload(meta);
        }
    }

    setupProviderActions() {
        const strategies = this.loro.providerManager.getStrategies();

        strategies.forEach((strategy: any) => {
            const provider = strategy.getUnderlyingProvider();
            const name = strategy.id;

            if (provider && provider.trystero) {
                if (!this.transferAction[name]) {
                    try {
                        const room = provider.trystero;
                        const [sendRequest, getRequest] = room.makeAction('f-req');
                        const [sendChunk, getChunk] = room.makeAction('f-data');
                        const [sendComplete, getComplete] = room.makeAction('f-done');

                        this.transferAction[name] = { sendRequest, sendChunk, sendComplete };

                        getRequest(async (hash: string, peerId: string) => {
                            this.handleFileRequest(hash, peerId, name);
                        });

                        getChunk((data: Uint8Array, peerId: string, metadata: any) => {
                            this.handleFileChunk(data, peerId, metadata);
                        });

                        logger.info(`[FileTransfer] Setup actions for ${name} provider`);
                    } catch (e) {
                        logger.error(`[FileTransfer] Failed to setup actions for ${name}`, e);
                    }
                }
            } else if (this.transferAction[name]) {
                delete this.transferAction[name];
            }
        });
    }

    async handleFileRequest(hash: string, peerId: string, providerName: string) {
        const metadata = this.fileRegistry.get(hash) as FileMetadata;
        if (!metadata) return;

        const file = this.app.vault.getAbstractFileByPath(metadata.path);
        if (file instanceof TFile) {
            try {
                const arrayBuffer = await this.app.vault.readBinary(file);
                const buffer = new Uint8Array(arrayBuffer);

                const actions = this.transferAction[providerName];
                if (actions) {
                    await actions.sendChunk(buffer, peerId, { hash });
                    logger.info(`[FileTransfer] Sent ${metadata.name} to ${peerId}`);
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

        for (const ownerId of metadata.owners) {
            const providerName = this.loro.providerManager.getPeerProvider(ownerId);
            if (providerName && this.transferAction[providerName]) {
                this.pendingDownloads.add(metadata.hash);
                this.transferAction[providerName].sendRequest(metadata.hash, ownerId);
                return;
            }
        }

        if (this.settings.enableS3Sync && this.s3Sync) {
            this.pendingDownloads.add(metadata.hash);
            this.s3Sync.downloadAsset(metadata.hash).then((data) => {
                if (data) {
                    this.handleFileChunk(data, 's3-system', { hash: metadata.hash });
                } else {
                    this.pendingDownloads.delete(metadata.hash);
                }
            }).catch(() => this.pendingDownloads.delete(metadata.hash));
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
