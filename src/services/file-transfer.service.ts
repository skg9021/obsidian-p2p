import { App, TFile, Notice, FileSystemAdapter, debounce } from 'obsidian';
import { logger } from './logger.service';
import { LoroService } from './loro.service';
import { P2PSettings } from '../settings';
import { S3SyncService } from './s3-sync.service';
import { LoroMap, LoroTreeNode, TreeID } from 'loro-crdt';

interface FileMetadata {
    hash: string;
    size: number;
    type: string;
    owners: string[]; // Loro Peer IDs that have this file
}

export class FileTransferService {
    private fileRegistry!: LoroMap;
    private transferAction: { [key: string]: any } = {}; // Map strategyId -> actions
    private pendingDownloads: Set<string> = new Set();
    
    // O(1) Lookup: Hash -> Set of Loro Node IDs
    private hashToNodeId: Map<string, Set<TreeID>> = new Map();
    
    // Chunk reassembly: Hash -> { Map(index -> data), totalChunks, received }
    private incomingChunks: Map<string, { chunks: Map<number, Uint8Array>, total: number, received: number }> = new Map();

    // Concurrency control
    private activeDownloads = 0;
    private downloadQueue: { path: string, hash: string, metadata: FileMetadata }[] = [];
    private readonly MAX_CONCURRENT_DOWNLOADS = 5;
    private readonly CHUNK_SIZE = 256 * 1024; // 256KB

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

        // 1. Initial full scan (debounced) to build lookup cache
        this.reconcileTreeWithDisk(true);

        // 2. Listen for doc changes (incremental)
        this.loro.doc.subscribe((event) => {
            // In a real implementation, we'd parse event.events to see specifically which nodes changed.
            // For now, we use a debounced reconcile which is still much better than immediate O(N).
            this.debouncedReconcile();
        });

        // 3. Listen for peer updates to retry the transfers
        this.loro.providerManager.onPeersUpdated(() => {
            this.debouncedReconcile();
        });

        // 4. Setup Trystero actions
        this.setupProviderActions();
    }

    private debouncedReconcile = debounce(() => this.reconcileTreeWithDisk(false), 1000, true);

    /**
     * Builds the hash-to-node cache and checks for missing files.
     */
    private reconcileTreeWithDisk(fullScan: boolean = false) {
        if (!this.loro.tree) return;
        
        if (fullScan) {
            this.hashToNodeId.clear();
        }
        
        const processNode = (node: LoroTreeNode) => {
            const data = node.data;
            const hash = data.get('hash') as string;
            
            if (hash) {
                // Update O(1) lookup cache
                let nodes = this.hashToNodeId.get(hash);
                if (!nodes) {
                    nodes = new Set();
                    this.hashToNodeId.set(hash, nodes);
                }
                nodes.add(node.id);

                const path = this.loro.getPath(node);
                const metadata = this.fileRegistry.get(hash) as FileMetadata;
                if (metadata) {
                    this.queueDownload(path, hash, metadata);
                }
            }

            const children = (node as any).children ? ((node as any).children() || []) : [];
            for (const child of children) {
                processNode(child);
            }
        };

        const roots = (this.loro.tree as any).roots() || [];
        for (const root of roots) {
            processNode(root);
        }

        this.processQueue();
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
                        const [sendDeltaRequest, getDeltaRequest] = room.makeAction('nd-req');
                        const [sendDelta, getDelta] = room.makeAction('nd-data');

                        this.transferAction[strategyId] = { 
                            sendRequest, sendChunk, sendComplete, 
                            sendDeltaRequest, sendDelta 
                        };

                        getDeltaRequest(async (payload: { id: string, frontiers: any[] }, peerId: string) => {
                            this.handleNoteDeltaRequest(payload.id, payload.frontiers, peerId, strategyId);
                        });

                        getDelta(async (payload: { id: string, delta: Uint8Array }, peerId: string) => {
                            this.handleNoteDelta(payload.id, payload.delta);
                        });

                        getRequest(async (hash: string, peerId: string) => {
                            this.handleFileRequest(hash, peerId, strategyId);
                        });

                        getChunk((chunkData: Uint8Array, peerId: string, metadata: any) => {
                            this.handleFileChunk(chunkData, peerId, metadata);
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
        // O(1) Lookup instead of tree traversal
        const nodeIds = this.hashToNodeId.get(hash);
        if (!nodeIds || nodeIds.size === 0) return;

        // Get the path from the first valid node
        const nodeId = nodeIds.values().next().value;
        const node = this.loro.tree.getNodeByID(nodeId);
        if (!node) return;

        const path = this.loro.getPath(node);
        const file = this.app.vault.getAbstractFileByPath(path);
        
        if (file instanceof TFile) {
            try {
                const arrayBuffer = await this.app.vault.readBinary(file);
                const fullBuffer = new Uint8Array(arrayBuffer);
                const actions = this.transferAction[strategyId];
                if (!actions) return;

                const totalChunks = Math.ceil(fullBuffer.length / this.CHUNK_SIZE);
                logger.info(`[FileTransfer] Sending ${file.name} in ${totalChunks} chunks to ${peerId}`);

                for (let i = 0; i < totalChunks; i++) {
                    const start = i * this.CHUNK_SIZE;
                    const end = Math.min(start + this.CHUNK_SIZE, fullBuffer.length);
                    const chunk = fullBuffer.slice(start, end);
                    
                    await actions.sendChunk(chunk, peerId, { 
                        hash, 
                        index: i, 
                        total: totalChunks 
                    });
                }
            } catch (e) {
                logger.error(`[FileTransfer] Failed to read/send ${path}`, e);
            }
        }
    }

    async handleNoteDeltaRequest(nodeId: string, remoteFrontiers: any[], peerId: string, strategyId: string) {
        const noteDoc = await this.loro.noteBlobService.getDoc(nodeId);
        if (!noteDoc) return;

        try {
            const delta = noteDoc.export({ mode: 'update', from: remoteFrontiers as any });
            if (delta.length > 0) {
                const actions = this.transferAction[strategyId];
                if (actions) {
                    await actions.sendDelta({ id: nodeId, delta }, peerId);
                    logger.info(`[FileTransfer] Sent ${delta.length} bytes delta for note ${nodeId} to ${peerId}`);
                }
            }
        } catch (e) {
            logger.error(`[FileTransfer] Failed to generate delta for ${nodeId}`, e);
        }
    }

    async handleNoteDelta(nodeId: string, delta: Uint8Array) {
        const noteDoc = await this.loro.noteBlobService.getDoc(nodeId);
        if (!noteDoc) return;

        try {
            noteDoc.import(delta);
            noteDoc.commit();
            
            // After applying delta, compute new hash and update Registry if needed
            const newSnapshot = noteDoc.export({ mode: 'snapshot' });
            const newHash = await this.loro.noteBlobService.computeHash(newSnapshot);
            await this.loro.noteBlobService.storeExternalSnapshot(newHash, newSnapshot);
            
            this.loro.applyToDisk();
            logger.info(`[FileTransfer] Applied ${delta.length} bytes delta for note ${nodeId}`);
        } catch (e) {
            logger.error(`[FileTransfer] Failed to apply delta for ${nodeId}`, e);
        }
    }

    async handleFileChunk(data: Uint8Array, peerId: string, metadata: any) {
        if (!metadata || !metadata.hash) return;
        const { hash, index, total } = metadata;
        
        // S3 fallback sends the whole file at once (index/total might be missing)
        if (index === undefined || total === undefined) {
            await this.finalizeFile(hash, data);
            return;
        }

        let incoming = this.incomingChunks.get(hash);
        if (!incoming) {
            incoming = { chunks: new Map(), total, received: 0 };
            this.incomingChunks.set(hash, incoming);
        }

        if (!incoming.chunks.has(index)) {
            incoming.chunks.set(index, data);
            incoming.received++;
        }

        if (incoming.received === incoming.total) {
            // Reassemble
            const totalLength = Array.from(incoming.chunks.values()).reduce((acc, c) => acc + c.length, 0);
            const combined = new Uint8Array(totalLength);
            let offset = 0;
            for (let i = 0; i < incoming.total; i++) {
                const chunk = incoming.chunks.get(i)!;
                combined.set(chunk, offset);
                offset += chunk.length;
            }
            this.incomingChunks.delete(hash);
            await this.finalizeFile(hash, combined);
        }
    }

    private async finalizeFile(hash: string, combinedData: Uint8Array) {
        const meta = this.fileRegistry.get(hash) as FileMetadata;
        if (!meta) return;

        // O(1) Lookup for path resolution
        const nodeIds = this.hashToNodeId.get(hash);
        if (!nodeIds || nodeIds.size === 0) return;
        
        const nodeId = nodeIds.values().next().value;
        const node = this.loro.tree.getNodeByID(nodeId);
        if (!node) return;
        const path = this.loro.getPath(node);

        try {
            await this.app.vault.adapter.writeBinary(path, combinedData.buffer as ArrayBuffer);
            new Notice(`Received file: ${path.split('/').pop()}`);

            // Mark ourselves as owner
            const myId = this.loro.doc.peerIdStr;
            if (!meta.owners.includes(myId)) {
                meta.owners.push(myId);
                this.fileRegistry.set(hash, meta);
                this.loro.doc.commit();
            }

            this.pendingDownloads.delete(hash);
            this.firstSeenAt.delete(hash);
            this.activeDownloads--;
            this.processQueue();
        } catch (e) {
            logger.error(`[FileTransfer] Failed to write ${path}`, e);
            this.pendingDownloads.delete(hash);
            this.activeDownloads--;
            this.processQueue();
        }
    }

    private async finalizeNoteBlob(hash: string, data: Uint8Array) {
        await this.loro.noteBlobService.storeExternalSnapshot(hash, data);
        this.pendingDownloads.delete(hash);
        this.activeDownloads--;

        // Trigger disk update for any nodes pointing to this hash
        this.loro.applyToDisk();
        this.processQueue();
    }

    private queueDownload(path: string, hash: string, metadata: FileMetadata) {
        const isMdNote = path.endsWith('.md') && this.settings.enableMdOffloading;
        
        if (!isMdNote && this.app.vault.getAbstractFileByPath(path)) return;
        if (this.pendingDownloads.has(hash)) return;

        const myId = this.loro.doc.peerIdStr;
        if (metadata.owners.includes(myId)) return;

        // Aggressive Replication Guard
        if (!this.settings.enableAggressiveReplication && !isMdNote) {
            // If not aggressive, and not a markdown note (metadata), don't queue if not opened
            // Actually, we WANT metadata for MD files always, but maybe not binary assets.
            // For now, let's stick to the user's "Aggressive Replication" toggle for all offloaded blobs.
            if (!this.app.workspace.getActiveFile() || this.app.workspace.getActiveFile()?.path !== path) {
                return; 
            }
        }

        // Check if already in queue
        if (this.downloadQueue.some(q => q.hash === hash)) return;

        this.downloadQueue.push({ path, hash, metadata });
        this.processQueue();
    }

    private processQueue() {
        if (this.activeDownloads >= this.MAX_CONCURRENT_DOWNLOADS) return;
        const next = this.downloadQueue.shift();
        if (!next) return;

        this.activeDownloads++;
        this.checkAndDownload(next.path, next.hash, next.metadata);
    }

    private checkAndDownload(path: string, hash: string, metadata: FileMetadata) {
        // --- Tiered Sync for MD Files ---
        // TODO: In v2.0, make MD offloading mandatory and remove setting check
        if (this.settings.enableMdOffloading && path.endsWith('.md')) {
            // 1. Try Delta Fetching first
            const nodeIds = this.hashToNodeId.get(hash);
            if (nodeIds && nodeIds.size > 0) {
                const nodeId = nodeIds.values().next().value.toString();
                this.tryDeltaSync(nodeId, hash, metadata);
                // We don't return here because tryDeltaSync is async/fire-and-forget.
                // We'll fallback to full snapshot if needed via the grace period logic below.
            }
        }

        // 2. Full Snapshot/Asset Download
        // 1. Try WebRTC first
        for (const ownerId of metadata.owners) {
            const connection = this.loro.providerManager.getPeerProvider(ownerId);
            if (connection) {
                const { strategyId, peer } = connection;
                const actions = this.transferAction[strategyId];
                if (actions && peer.peerId) {
                    this.pendingDownloads.add(hash);
                    actions.sendRequest(hash, peer.peerId);
                    logger.info(`[FileTransfer] Requested ${path} from ${peer.name} (${ownerId}) via ${strategyId}`);
                    return;
                }
            }
        }

        // 2. Fallback to S3 with grace period
        if (this.settings.enableS3Sync && this.s3Sync) {
            if (!this.firstSeenAt.has(hash)) {
                this.firstSeenAt.set(hash, Date.now());
                this.activeDownloads--; // Release spot for now
                this.downloadQueue.push({ path, hash, metadata }); // Put back in queue
                return; 
            }

            const elapsed = Date.now() - (this.firstSeenAt.get(hash) || 0);
            const gracePeriod = 15000; // 15 seconds for P2P discovery

            if (elapsed > gracePeriod) {
                this.pendingDownloads.add(hash);
                logger.info(`[FileTransfer] WebRTC timed out for ${path}. Falling back to S3.`);
                this.s3Sync.downloadAsset(hash).then((data) => {
                    if (data) {
                        if (path.endsWith('.md') && this.settings.enableMdOffloading) {
                            this.finalizeNoteBlob(hash, data);
                        } else {
                            this.handleFileChunk(data, 's3-system', { hash: hash });
                        }
                    } else {
                        this.pendingDownloads.delete(hash);
                        this.activeDownloads--;
                        this.processQueue();
                    }
                }).catch(() => {
                    this.pendingDownloads.delete(hash);
                    this.activeDownloads--;
                    this.processQueue();
                });
            } else {
                this.activeDownloads--;
                this.downloadQueue.push({ path, hash, metadata });
            }
        } else {
            // No S3, just keep waiting for P2P
            this.activeDownloads--;
            this.downloadQueue.push({ path, hash, metadata });
        }
    }

    async handleLocalFile(file: TFile) {
        if (file.extension === 'md') return;

        // Size Guardrail (10MB default)
        const maxSizeInBytes = (this.settings.maxSyncFileSize || 10) * 1024 * 1024;
        if (file.stat.size > maxSizeInBytes) {
            logger.warn(`[FileTransfer] Skipping ${file.path} (${(file.stat.size / 1024 / 1024).toFixed(2)} MB) - Exceeds sync limit.`);
            new Notice(`P2P Sync: ${file.name} is too large (> ${this.settings.maxSyncFileSize}MB) and will not be synced.`);
            return;
        }

        try {
            const arrayBuffer = await this.app.vault.readBinary(file);
            const hash = await this.computeHash(arrayBuffer);
            const myId = this.loro.doc.peerIdStr;

            // 1. Update/Ensure Tree Node has the hash
            this.loro.getOrCreateNode(file.path, false, hash);

            // 2. Index the hash locally for O(1) lookup
            let nodes = this.hashToNodeId.get(hash);
            if (!nodes) {
                nodes = new Set();
                this.hashToNodeId.set(hash, nodes);
            }
            const nodeId = this.loro.getIDByPath(file.path);
            if (nodeId) nodes.add(nodeId);

            // 3. Update File Registry
            const existing = this.fileRegistry.get(hash) as FileMetadata;
            if (existing) {
                if (!existing.owners.includes(myId)) {
                    existing.owners.push(myId);
                    this.fileRegistry.set(hash, existing);
                }
            } else {
                const metadata: FileMetadata = {
                    hash,
                    size: file.stat.size,
                    type: file.extension,
                    owners: [myId]
                };
                this.fileRegistry.set(hash, metadata);
            }
            this.loro.doc.commit();

            if (this.settings.enableMdOffloading && file.extension === 'md') {
                // Pin the current snapshot to IndexedDB
                const nodeId = this.loro.getIDByPath(file.path)?.toString();
                if (nodeId) {
                    const noteDoc = await this.loro.noteBlobService.getDoc(nodeId);
                    const snapshot = noteDoc.export({ mode: 'snapshot' });
                    await this.loro.noteBlobService.storeExternalSnapshot(hash, snapshot);
                }
            }

            if (this.settings.enableS3Sync && this.s3Sync) {
                await this.s3Sync.uploadAsset(new Uint8Array(arrayBuffer), file.extension);
            }
        } catch (e) {
            logger.error(`[FileTransfer] Failed to process local file ${file.path}`, e);
        }
    }

    async handleLocalRename(file: TFile, oldPath: string) {
        // Tree handles moves natively via nodeId. 
        // We just need to ensure the new path is indexed locally.
        await this.handleLocalFile(file);
    }

    async handleLocalDelete(file: TFile) {
        // Tree deletion is handled by LoroService.handleLocalDelete
        // We might want to remove ourselves from owners in the registry here.
        // But hashes are shared, so we only remove if no more tree nodes point to it (TODO).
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

    private async tryDeltaSync(nodeId: string, targetHash: string, metadata: FileMetadata) {
        for (const ownerId of metadata.owners) {
            const connection = this.loro.providerManager.getPeerProvider(ownerId);
            if (connection) {
                const { strategyId, peer } = connection;
                const actions = this.transferAction[strategyId];
                if (actions && peer.peerId) {
                    const localDoc = await this.loro.noteBlobService.getDoc(nodeId);
                    const localFrontiers = localDoc.frontiers();
                    actions.sendDeltaRequest({ id: nodeId, frontiers: localFrontiers }, peer.peerId);
                    logger.debug(`[FileTransfer] Requested delta for note ${nodeId} from ${peer.name}`);
                }
            }
        }
    }
}
