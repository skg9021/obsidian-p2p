import { App, TFile, Notice, FileSystemAdapter, debounce } from 'obsidian';
import { logger } from './logger.service';
import { LoroService } from './loro.service';
import { P2PSettings } from '../settings';
import { S3SyncService } from './s3-sync.service';
import { LoroMap, LoroTreeNode, TreeID } from 'loro-crdt';
import { FileMetadata } from './p2p-types';
import { ProviderManager } from './provider-manager.service';
import { NoteBlobService } from './note-blob.service';

export class FileTransferService {
    private fileRegistry!: LoroMap;
    private transferAction: { [key: string]: any } = {}; // Map strategyId -> actions
    private pendingDownloads: Set<string> = new Set();
    
    // O(1) Lookup: Hash -> Set of Loro Node IDs
    private hashToNodeId: Map<string, Set<string>> = new Map();
    
    // Chunk reassembly: Hash -> { Map(index -> data), totalChunks, received }
    private incomingChunks: Map<string, { chunks: Map<number, Uint8Array>, total: number, received: number }> = new Map();
    
    // Lightweight cache for local file hashes to avoid redundant hashing
    // Map<path, { hash: string, mtime: number }>
    private localFileHashCache: Map<string, { hash: string, mtime: number }> = new Map();

    // Concurrency control
    private activeDownloads = 0;
    private downloadQueue: { path: string, hash: string, metadata: FileMetadata }[] = [];
    private readonly MAX_CONCURRENT_DOWNLOADS = 5;
    private readonly CHUNK_SIZE = 64 * 1024; // 64KB - Safe for MQTT brokers and WebRTC

    // Track when we first saw a file to handle grace period for S3 fallback
    private firstSeenAt: Map<string, number> = new Map();

    constructor(
        private app: App,
        private loro: LoroService,
        private providerManager: ProviderManager,
        private noteBlob: NoteBlobService,
        private settings: P2PSettings,
        private s3Sync: S3SyncService
    ) {
    }

    initialize() {
        if (!this.loro.doc) return;
        this.fileRegistry = this.loro.doc.getMap('file-registry');

        // 1. Initial full scan (debounced) to build lookup cache
        this.reconcileTreeWithDisk(true);

        // 2. Start Proactive Scan of the disk (Async)
        setTimeout(() => this.proactiveScan(), 2000); 

        // 3. Listen for doc changes (incremental)
        this.loro.doc.subscribe((event) => {
            this.debouncedReconcile();
        });

        // 4. Listen for peer updates to retry the transfers
        this.providerManager.onPeersUpdated(() => {
            // Re-run setup in case rooms became available after initial init
            this.setupProviderActions();
            this.debouncedReconcile();
        });

        // 5. Setup Trystero actions
        this.setupProviderActions();
    }

    private debouncedReconcile = debounce(() => this.reconcileTreeWithDisk(false), 1000, true);

    /**
     * Builds the hash-to-node cache and checks for missing files.
     */
    private async reconcileTreeWithDisk(fullScan: boolean = false) {
        if (!this.loro.tree) return;
        
        if (fullScan) {
            this.hashToNodeId.clear();
        }
        
        const processNode = async (node: LoroTreeNode) => {
            const data = node.data;
            const hash = data.get('hash') as string;
            
            if (hash) {
                // Update O(1) lookup cache
                let nodes = this.hashToNodeId.get(hash);
                if (!nodes) {
                    nodes = new Set();
                    this.hashToNodeId.set(hash, nodes);
                }
                nodes.add(node.id.toString());

                const path = this.loro.getPath(node);
                const metadata = this.fileRegistry.get(hash) as FileMetadata;
                
                // --- Hash-Aware Sync Logic ---
                const file = this.app.vault.getAbstractFileByPath(path);
                let needsDownload = false;

                if (!file) {
                    // Scenario 1: File is missing from disk
                    needsDownload = true;
                } else if (file instanceof TFile) {
                    // Scenario 2: File exists but might be outdated
                    const cached = this.localFileHashCache.get(path);
                    if (!cached || cached.mtime !== file.stat.mtime || cached.hash !== hash) {
                        // Skip expensive hashing if mtime matches and we already know the hash
                        if (cached && cached.mtime === file.stat.mtime && cached.hash !== hash) {
                            needsDownload = true;
                        } else if (!cached || cached.mtime !== file.stat.mtime) {
                            // Re-verify hash on disk if mtime changed or not in cache
                            const arrayBuffer = await this.app.vault.readBinary(file);
                            const actualHash = await this.noteBlob.computeHash(new Uint8Array(arrayBuffer));
                            this.localFileHashCache.set(path, { hash: actualHash, mtime: file.stat.mtime });
                            if (actualHash !== hash) {
                                needsDownload = true;
                            }
                        }
                    }
                }

                if (!metadata) {
                    // Scenario 3: Metadata missing from registry
                    const file = this.app.vault.getAbstractFileByPath(path);
                    if (file instanceof TFile) {
                        // If we have it locally, self-heal the registry
                        this.repairRegistryEntry(path, hash);
                    } else {
                        // Truly missing everywhere, probe peers
                        this.requestMetadata(hash);
                    }
                } else if (needsDownload) {
                    this.queueDownload(path, hash, metadata, true); // Force bypass owners
                }
            }

            const children = (node as any).children ? ((node as any).children() || []) : [];
            for (const child of children) {
                await processNode(child);
            }
        };

        const roots = (this.loro.tree as any).roots() || [];
        for (const root of roots) {
            await processNode(root);
        }

        this.processQueue();
    }

    private setupProviderActions() {
        this.providerManager.getStrategies().forEach(strategy => {
            const p = strategy.provider;
            const strategyId = strategy.id;
            
            if (p && p.room) {
                if (!this.transferAction[strategyId]) {
                    try {
                        const room = p.room;
                        const [sendRequest, getRequest] = room.makeAction('f-req');
                        const [sendChunk, getChunk] = room.makeAction('f-data');
                        
                        // Metadata Probing
                        const [sendMetaReq, getMetaReq] = room.makeAction('f-meta-req');
                        const [sendMetaRes, getMetaRes] = room.makeAction('f-meta-res');

                        this.transferAction[strategyId] = { 
                            sendRequest, sendChunk, sendMetaReq, sendMetaRes 
                        };

                        getRequest(async (hash: string, peerId: string) => {
                            this.handleFileRequest(hash, peerId, strategyId);
                        });

                        getChunk((payload: any, peerId: string) => {
                            this.handleFileChunk(payload, peerId, strategyId);
                        });

                        getMetaReq((hash: string, peerId: string) => {
                            logger.debug(`[FileTransfer] Peer ${peerId} requested metadata for ${hash.substring(0,8)}`);
                            const meta = this.fileRegistry.get(hash) as any;
                            if (meta) {
                                sendMetaRes(meta.toJSON ? meta.toJSON() : meta, peerId);
                            }
                        });

                        getMetaRes((meta: FileMetadata, peerId: string) => {
                            logger.info(`[FileTransfer] Received metadata response for ${meta.hash?.substring(0,8)} from peer ${peerId}`);
                            if (meta && meta.hash) {
                                const existing = this.fileRegistry.get(meta.hash);
                                if (!existing) {
                                    this.fileRegistry.set(meta.hash, meta);
                                    this.loro.doc.commit();
                                    this.debouncedReconcile();
                                    logger.info(`[FileTransfer] Resolved missing metadata for ${meta.hash.substring(0,8)} via peer ${peerId}`);
                                }
                            }
                        });

                        logger.info(`[FileTransfer] Setup actions for ${strategyId}`);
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
        const node = this.loro.tree.getNodeByID(nodeId as any);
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
                logger.info(`[FileTransfer] Sending ${file.name} in ${totalChunks} chunks to ${peerId} via ${strategyId}`);

                for (let i = 0; i < totalChunks; i++) {
                    const start = i * this.CHUNK_SIZE;
                    const end = Math.min(start + this.CHUNK_SIZE, fullBuffer.length);
                    const chunk = fullBuffer.slice(start, end);
                    
                    // Convert Uint8Array to Array for JSON-safe Trystero transport
                    await actions.sendChunk({ 
                        hash, 
                        index: i, 
                        total: totalChunks,
                        chunk: Array.from(chunk)
                    }, peerId);
                }
            } catch (e) {
                logger.error(`[FileTransfer] Failed to read/send ${path}`, e);
            }
        }
    }

    async handleFileChunk(payload: any, peerId: string, strategyId: string) {
        // Fallback for S3 system or legacy calls where payload is just data
        if (payload instanceof Uint8Array) {
            // This usually happens during S3 fallback or system internal transfers
            return; 
        }

        const { hash, index, total, chunk: rawChunk } = payload;
        
        if (!hash || !rawChunk) {
            logger.warn(`[FileTransfer] Received malformed chunk from ${peerId} via ${strategyId}`);
            return;
        }

        // Reconstruct Uint8Array from JSON-serialized Array
        const chunk = new Uint8Array(rawChunk);

        // S3 fallback sends the whole file at once (index/total might be missing)
        if (index === undefined || total === undefined) {
            await this.finalizeFile(hash, chunk);
            return;
        }

        let incoming = this.incomingChunks.get(hash);
        if (!incoming) {
            incoming = { chunks: new Map(), total, received: 0 };
            this.incomingChunks.set(hash, incoming);
        }

        if (!incoming.chunks.has(index)) {
            incoming.chunks.set(index, chunk);
            incoming.received++;
            if (incoming.received % 5 === 0 || incoming.received === total) {
                logger.debug(`[FileTransfer] Progress for ${hash.substring(0,8)}: ${incoming.received}/${total} chunks`);
            }
        }

        if (incoming.received === incoming.total) {
            // Reassemble
            const totalLength = Array.from(incoming.chunks.values()).reduce((acc, c) => acc + c.length, 0);
            const combined = new Uint8Array(totalLength);
            let offset = 0;
            for (let i = 0; i < incoming.total; i++) {
                const c = incoming.chunks.get(i)!;
                combined.set(c, offset);
                offset += c.length;
            }
            this.incomingChunks.delete(hash);
            await this.finalizeFile(hash, combined);
        }
    }

    private async finalizeFile(hash: string, combinedData: Uint8Array) {
        const meta = this.fileRegistry.get(hash) as FileMetadata;
        if (!meta) {
            logger.warn(`[FileTransfer] Received data for unknown hash: ${hash}`);
            return;
        }

        const nodes = this.hashToNodeId.get(hash);
        if (!nodes || nodes.size === 0) return;

        const nodeId = nodes.values().next().value;
        const node = this.loro.tree.getNodeByID(nodeId as any);
        if (!node) return;

        const path = this.loro.getPath(node);
        const folderPath = path.substring(0, path.lastIndexOf('/'));
        
        if (folderPath && !this.app.vault.getAbstractFileByPath(folderPath)) {
            await this.app.vault.createFolder(folderPath);
        }

        try {
            const existingFile = this.app.vault.getAbstractFileByPath(path);
            if (existingFile instanceof TFile) {
                await this.app.vault.modifyBinary(existingFile, combinedData.buffer as any);
            } else {
                await this.app.vault.createBinary(path, combinedData.buffer as any);
            }
            
            // Update local hash cache immediately to prevent redundant re-sync
            const file = this.app.vault.getAbstractFileByPath(path) as TFile;
            if (file) {
                this.localFileHashCache.set(path, { hash, mtime: file.stat.mtime });
            }

            const myId = this.loro.doc.peerIdStr;
            if (!meta.owners.includes(myId)) {
                meta.owners.push(myId);
                this.fileRegistry.set(hash, meta);
                this.loro.doc.commit();
            }
            
            logger.info(`[FileTransfer] File finalized: ${path}`);
            new Notice(`P2P Sync: Received ${path.split('/').pop()}`);
        } catch (e) {
            logger.error(`[FileTransfer] Failed to write ${path}`, e);
            this.pendingDownloads.delete(hash);
            this.activeDownloads--;
            this.processQueue();
        }
    }

    private async finalizeNoteBlob(hash: string, data: Uint8Array) {
        await this.noteBlob.storeExternalSnapshot(hash, data);
        this.pendingDownloads.delete(hash);
        this.activeDownloads--;

        // Trigger disk update for any nodes pointing to this hash
        this.loro.applyToDisk();
        this.processQueue();
    }

    private queueDownload(path: string, hash: string, metadata: FileMetadata, force: boolean = false) {
        const isMdNote = path.endsWith('.md') && this.settings.enableMdOffloading;
        const myId = this.loro.doc.peerIdStr;
        const existingFile = this.app.vault.getAbstractFileByPath(path);

        // Bypass checks if hash mismatch or missing file
        if (!force) {
            if (!isMdNote && existingFile) return;
            if (metadata.owners.includes(myId)) return;
        }

        if (this.pendingDownloads.has(hash)) return;

        // Aggressive Replication Guard (only applies if we are NOT viewing it AND it exists)
        if (!this.settings.enableAggressiveReplication && !isMdNote && existingFile) {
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
        // 1. Delta Sync for MD Files (Handled via LoroProvider actions)
        if (this.settings.enableMdOffloading && path.endsWith('.md')) {
            const nodeIds = this.hashToNodeId.get(hash);
            if (nodeIds && nodeIds.size > 0) {
                const nodeId = nodeIds.values().next().value.toString();
                this.providerManager.getStrategies().forEach(strategy => {
                    if (strategy.provider) {
                        const noteDocPromise = this.noteBlob.getDoc(nodeId);
                        noteDocPromise.then(doc => {
                            try {
                                // Use VersionVector for delta sync
                                const vv = doc.version().encode();
                                strategy.provider.requestNoteSync(nodeId, vv);
                            } catch (e) {
                                logger.error(`[FileTransfer] Failed to request note sync for ${nodeId}`, e);
                            }
                        }).catch(e => {
                            logger.error(`[FileTransfer] Failed to load note doc ${nodeId} for delta sync`, e);
                        });
                    }
                });

                // IMPORTANT: Note sync is a "hot" push/pull path handled by LoroProvider callbacks.
                // We don't want it to occupy a binary download slot or fall through to binary f-req.
                this.pendingDownloads.delete(hash);
                this.activeDownloads--;
                this.processQueue();
                return; // Fix Gap 2: prevent fall-through to binary f-req
            }
        }

        // 2. Full Snapshot/Asset Download
        for (const ownerId of metadata.owners) {
            const connection = this.providerManager.getPeerProvider(ownerId);
            if (connection) {
                const { strategyId, peer } = connection;
                const actions = this.transferAction[strategyId];
                if (actions && peer.peerId) {
                    this.pendingDownloads.add(hash);
                    actions.sendRequest(hash, peer.peerId);
                    logger.info(`[FileTransfer] Requested ${path} from ${peer.name} via ${strategyId}`);
                    return;
                }
            }
        }

        // 2. Fallback to S3 with grace period
        if (this.settings.enableS3Sync && this.s3Sync) {
            if (!this.firstSeenAt.has(hash)) {
                this.firstSeenAt.set(hash, Date.now());
                this.activeDownloads--;
                this.downloadQueue.push({ path, hash, metadata });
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
                            // S3 sends raw Uint8Array, handleFileChunk can handle this as a single "chunk"
                            this.finalizeFile(hash, data);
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
        if (file.extension === 'md' && !this.settings.enableMdOffloading) return;

        // Size Guardrail (10MB default)
        const maxSizeInBytes = (this.settings.maxSyncFileSize || 10) * 1024 * 1024;
        if (file.stat.size > maxSizeInBytes) {
            logger.warn(`[FileTransfer] Skipping ${file.path} (${(file.stat.size / 1024 / 1024).toFixed(2)} MB) - Exceeds sync limit.`);
            new Notice(`P2P Sync: ${file.name} is too large (> ${this.settings.maxSyncFileSize}MB) and will not be synced.`);
            return;
        }

        try {
            const arrayBuffer = await this.app.vault.readBinary(file);
            const hash = await this.noteBlob.computeHash(new Uint8Array(arrayBuffer));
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
            if (nodeId) nodes.add(nodeId.toString());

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

            // Cache current state locally
            this.localFileHashCache.set(file.path, { hash, mtime: file.stat.mtime });

            if (this.settings.enableMdOffloading && file.extension === 'md') {
                const nodeId = this.loro.getIDByPath(file.path)?.toString();
                if (nodeId) {
                    const noteDoc = await this.noteBlob.getDoc(nodeId);
                    const snapshot = noteDoc.export({ mode: 'snapshot' });
                    await this.noteBlob.storeExternalSnapshot(hash, snapshot);
                }
            }

            if (this.settings.enableS3Sync && this.s3Sync) {
                await this.s3Sync.uploadAsset(new Uint8Array(arrayBuffer), file.extension);
            }
        } catch (e) {
            logger.error(`[FileTransfer] Failed to process local file ${file.path}`, e);
        }
    }

    /**
     * Proactively scans the entire vault and ensures all files are indexed in Loro.
     * Uses mtime cache to avoid redundant work.
     */
    async proactiveScan() {
        logger.info(`[FileTransfer] Starting proactive vault scan...`);
        const files = this.app.vault.getFiles();
        let indexed = 0;
        let skipped = 0;

        for (const file of files) {
            // Ignore hidden files or those in .obsidian 
            if (file.path.startsWith('.') || file.path.includes('/.')) {
                continue;
            }

            const cached = this.localFileHashCache.get(file.path);
            if (cached && cached.mtime === file.stat.mtime && this.loro.getIDByPath(file.path)) {
                skipped++;
                continue;
            }

            await this.handleLocalFile(file);
            indexed++;

            // Yield occasionally to keep UI responsive
            if (indexed % 20 === 0) {
                await new Promise(resolve => setTimeout(resolve, 0));
            }
        }

        if (indexed > 0) {
            this.loro.doc.commit();
            this.debouncedReconcile();
        }

        logger.info(`[FileTransfer] Proactive scan complete. Indexed: ${indexed}, Skipped: ${skipped}`);
    }

    async handleLocalRename(file: TFile, oldPath: string) {
        await this.loro.handleLocalRename(oldPath, file.path);
        await this.handleLocalFile(file);
    }

    async handleLocalDelete(file: TFile) {
        await this.loro.handleLocalDelete(file.path);
        // Remove from hash index
        this.hashToNodeId.forEach((nodes, hash) => {
            nodes.delete(file.path);
            if (nodes.size === 0) this.hashToNodeId.delete(hash);
        });
    }

    debugState() {
        logger.info('--- FileTransferService State ---');
        logger.info('Loro PeerID:', this.loro.doc.peerIdStr);
        logger.info('Pending Downloads:', Array.from(this.pendingDownloads));
        logger.info(this.loro.dumpTree());
    }

    private async repairRegistryEntry(path: string, hash: string) {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) {
            try {
                // If it's a note but we don't have it in CAS, we can't repair yet. 
                // But for regular binary files, we can just hash the actual file.
                if (file.extension === 'md' && this.settings.enableMdOffloading) {
                    const snap = await this.noteBlob.getStoredSnapshot(hash);
                    if (!snap) return; 
                }

                logger.info(`[FileTransfer] Self-healing registry for ${path} (${hash.substring(0,8)})`);
                await this.handleLocalFile(file);
            } catch (e) {
                // Ignore failures during background repair
            }
        }
    }

    private async requestMetadata(hash: string) {
        // Debounce probing to avoid network storm
        const lastProbe = this.firstSeenAt.get(hash) || 0;
        if (Date.now() - lastProbe < 5000) return; 
        this.firstSeenAt.set(hash, Date.now());

        // Contextual Debugging: Figure out which paths point to this hash
        const nodeIds = this.hashToNodeId.get(hash);
        const paths: string[] = [];
        if (nodeIds) {
            for (const id of nodeIds) {
                const node = this.loro.tree.getNodeByID(id as any); // Cast for diagnostic lookup
                if (node) paths.push(this.loro.getPath(node));
            }
        }
        
        const registryStatus = this.fileRegistry.get(hash) ? 'EXISTS' : 'MISSING';
        logger.info(`[FileTransfer] Probing metadata for hash ${hash.substring(0, 8)}. Paths: [${paths.join(', ')}]. Local Registry: ${registryStatus}`);
        
        Object.values(this.transferAction).forEach(actions => {
            if (actions.sendMetaReq) {
                actions.sendMetaReq(hash);
            }
        });
    }
}
