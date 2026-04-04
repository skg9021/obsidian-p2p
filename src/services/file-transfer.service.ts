import { App, TFile, Notice, debounce } from 'obsidian';
import { logger } from './logger.service';
import { LoroService } from './loro.service';
import { P2PSettings } from '../settings';
import { S3SyncService } from './s3-sync.service';
import { LoroMap, LoroTreeNode } from 'loro-crdt';
import { AssetRegistryEntry, RegistryMetadata } from './p2p-types';
import { IProviderManager, INoteBlobService, IVaultSyncService } from './interfaces';

// Sub-services interfaces (simplified for now or use concrete if no circularity)
import { VaultReconciler } from './transfer/vault-reconciler.service';
import { AssetProber } from './transfer/asset-prober.service';
import { ChunkEngine } from './transfer/chunk-engine.service';
import { S3FallbackManager } from './transfer/s3-fallback.service';
import { LoroCore } from './loro/loro-core';

/**
 * FileTransferService: The Orchestrator for P2P binary asset synchronization.
 * Follows SOLID principles by delegating logic to focused sub-services.
 */
export class FileTransferService {
    /**
     * Helper to access the Loro-managed asset registry.
     * This registry maps content hashes to metadata like filenames and sizes.
     */
    private get assetRegistry(): LoroMap {
        return this.loro.assetRegistry;
    }
    private transferAction: { [key: string]: any } = {};
    private pendingDownloads: Set<string> = new Set();
    private downloadQueue: { path: string, hash: string, metadata: AssetRegistryEntry }[] = [];
    
    // Concurrency control
    private activeDownloads = 0;
    private readonly MAX_CONCURRENT_DOWNLOADS = 5;

    /**
     * Initializes the FileTransferService with required dependencies.
     * Uses Pure Dependency Injection to remain decoupled from Obsidian's global state.
     * 
     * @param app Obsidian App instance.
     * @param loro CRDT LoroService for metadata management.
     * @param providerManager P2P network strategy manager.
     * @param noteBlob Service for hash computation and note-specific blobs.
     * @param settings Plugin settings.
     * @param s3Sync Fallback S3 synchronization service.
     * @param reconciler Logic for scanning local vs remote file states.
     * @param prober Discovery logic for locating files across the peer network.
     * @param chunkEngine Logic for segmenting and reassembling large files.
     * @param s3Fallback Decision logic for when to use cloud vs p2p.
     */
    constructor(
        private app: App,
        private loro: LoroService,
        private providerManager: IProviderManager,
        private noteBlob: INoteBlobService,
        private settings: P2PSettings,
        private s3Sync: S3SyncService,
        private reconciler: VaultReconciler,
        private prober: AssetProber,
        private chunkEngine: ChunkEngine,
        private s3Fallback: S3FallbackManager
    ) {
        // Lightweight constructor
    }

    /**
     * Wires up event listeners and begins initial disk reconciliation.
     * Should be called during Phase 4 of the bootstrapper sequence.
     */
    initialize() {
        if (!this.loro.doc) return;

        this.debouncedReconcile(true);

        // Schedule a proactive background scan with a small delay to avoid UI freeze
        setTimeout(() => {
            this.reconciler.proactiveScan(
                (path) => this.loro.getIDByPath(path),
                (file) => this.handleLocalFile(file)
            );
        }, 3000);

        // Listen for remote sync completion to ensure we catch changes from other peers
        this.loro.onSyncComplete = () => {
            logger.debug('[FileSync] Loro Sync Session Complete. Triggering full reconciliation.');
            this.debouncedReconcile(true);
        };

        // Subscribe to local/remote CRDT commits
        this.loro.doc.subscribe(() => this.debouncedReconcile());

        // React to network changes
        this.providerManager.onPeersUpdated(() => {
            this.setupProviderActions();
            this.debouncedReconcile();
        });

        this.setupProviderActions();
    }

    private debouncedReconcile = debounce(async (full: boolean = false) => {
        if (!this.loro.tree) return;
        
        const missingHashes = await this.reconciler.reconcile(
            this.loro.tree.roots() as LoroTreeNode[],
            this.loro.vaultRegistry,
            (node) => this.loro.getPath(node),
            full
        );
        
        for (const hash of missingHashes) {
            const registryMeta = this.assetRegistry.get(hash) as AssetRegistryEntry;
            const nodeIds = this.reconciler.getNodesByHash(hash);
            const path = nodeIds.length > 0 ? this.loro.getPath(this.loro.tree.getNodeByID(nodeIds[0] as any)!) : 'unknown';

            // Always queue the download, even if registryMeta is null.
            // checkAndDownload will handle the missing metadata by probing and waiting.
            this.queueDownload(path, hash, registryMeta);
        }
        this.processQueue();
    }, 1500, true);

    /**
     * Binds the P2P message handlers ('f-req' and 'f-data') to the current network providers.
     * This ensures the service can respond to other peers' requests for file chunks.
     */
    private setupProviderActions() {
        this.providerManager.getStrategies().forEach(strategy => {
            const p = strategy.provider;
            const strategyId = strategy.id;
            
            if (p && p.room && !this.transferAction[strategyId]) {
                const room = p.room;
                const [sendRequest, getRequest] = room.makeAction('f-req');
                const [sendChunk, getChunk] = room.makeAction('f-data');
                
                this.transferAction[strategyId] = { sendRequest, sendChunk };

                // Handle incoming requests for our files
                getRequest(async (hash: string, peerId: string) => this.handleFileRequest(hash, peerId, strategyId));
                // Handle incoming chunks for files we requested
                getChunk((payload: any, peerId: string) => this.handleFileChunk(payload, peerId, strategyId));

                // Discovery Probes
                p.setProbeCallbacks(
                    (hash, peerId) => {
                        logger.debug(`[FileSync] Received Probe Request for ${hash.substring(0,8)} from ${peerId}`);
                        if (this.reconciler.getNodesByHash(hash).length > 0) {
                            logger.debug(`[FileSync] Replying to Probe: I HAVE ${hash.substring(0,8)}`);
                            p.replyToProbe(hash, peerId);
                        }
                    },
                    (hash, loroId) => {
                        logger.debug(`[FileSync] Received Probe Response: Loro Peer ${loroId} has ${hash.substring(0,8)}`);
                        this.prober.recordProvider(hash, loroId);
                        
                        // Prioritize this hash in the queue now that we have a provider
                        const index = this.downloadQueue.findIndex(q => q.hash === hash);
                        if (index > 0) {
                            const item = this.downloadQueue.splice(index, 1)[0];
                            this.downloadQueue.unshift(item);
                        }
                        
                        this.processQueue();
                    }
                );
            }
        });
    }

    /**
     * Responds to a remote peer's request for a specific file (by hash).
     * Reads the file from Obsidian vault and streams it as chunks.
     * 
     * @param hash SHA-256 hash of the requested file content.
     * @param peerId Peer ID of the requester.
     * @param strategyId Which network strategy (local/mqtt) to use.
     */
    async handleFileRequest(hash: string, peerId: string, strategyId: string) {
        const nodeIds = this.reconciler.getNodesByHash(hash);
        if (nodeIds.length === 0) {
            logger.warn(`[FileSync] Received request for unknown hash: ${hash.substring(0,8)} from Peer ${peerId}. Metadata desync likely.`);
            return;
        }

        const node = this.loro.tree.getNodeByID(nodeIds[0] as any);
        if (!node) {
            logger.warn(`[FileSync] Node ID ${nodeIds[0]} found in reconciler for hash ${hash.substring(0,8)} but MIA in Loro Tree.`);
            return;
        }

        const path = this.loro.getPath(node);
        const file = this.app.vault.getAbstractFileByPath(path);
        
        if (file instanceof TFile) {
            try {
                const data = await this.app.vault.readBinary(file);
                const actions = this.transferAction[strategyId];
                if (!actions) return;

                logger.debug(`[FileSync] Sending ${file.name} (${hash.substring(0,8)}) to ${peerId} via ${strategyId}`);
                // Use ChunkEngine for segmentation to support reassembly at the receiving end
                this.chunkEngine.segment(hash, new Uint8Array(data), async (payload) => {
                    try {
                        await actions.sendChunk(payload, peerId);
                    } catch (err) {
                        logger.error(`[FileSync] Failed to send chunk ${payload.index} for ${hash.substring(0,8)}`, err);
                    }
                });
            } catch (err) {
                logger.error(`[FileSync] Failed to read file for request: ${path}`, err);
            }
        }
    }

    /**
     * Handles an incoming file chunk from a remote peer.
     * Passes the chunk to ChunkEngine for reassembly.
     * 
     * @param payload Chunk payload including data, index, and total count.
     * @param peerId Peer ID of the sender.
     * @param strategyId Network strategy used for the chunk.
     */
    async handleFileChunk(payload: any, peerId: string, strategyId: string) {
        const { hash, index, total, chunk: rawChunk } = payload;
        const chunkData = new Uint8Array(rawChunk);

        const combinedData = this.chunkEngine.processChunk(hash, index, total, chunkData);
        if (combinedData) {
            await this.finalizeFile(hash, combinedData);
        }
    }

    /**
     * Finalizes the file download once all chunks are received.
     * Writes the binary data to the Obsidian vault and updates the local sync cache.
     * 
     * @param hash SHA-256 hash of the completed file.
     * @param data Raw binary data of the file.
     */
    private async finalizeFile(hash: string, data: Uint8Array) {
        const nodeIds = this.reconciler.getNodesByHash(hash);
        if (nodeIds.length === 0) {
            logger.warn(`[FileSync] Finalize aborted: No nodes found for hash ${hash.substring(0,8)}. Hash might have been orphaned during download.`);
            return;
        }

        // Handle possible multiple node IDs for the same hash (e.g. file duplicates)
        for (const nodeId of nodeIds) {
            const node = this.loro.tree.getNodeByID(nodeId as any);
            if (!node || node.isDeleted()) continue;

            const finalPath = this.loro.getPath(node);
            const folderPath = finalPath.substring(0, finalPath.lastIndexOf('/'));
            
            // Ensure parent folders exist before writing
            if (folderPath && !this.app.vault.getAbstractFileByPath(folderPath)) {
                await this.app.vault.createFolder(folderPath);
            }

            try {
                const existing = this.app.vault.getAbstractFileByPath(finalPath);
                if (existing instanceof TFile) {
                    await this.app.vault.modifyBinary(existing, data.buffer as any);
                } else {
                    await this.app.vault.createBinary(finalPath, data.buffer as any);
                }
                
                // Update reconciliation cache to reflect the new file state
                this.reconciler.updateCache(finalPath, hash, (this.app.vault.getAbstractFileByPath(finalPath) as TFile).stat.mtime);
                logger.info(`[FileSync] Finalized: ${finalPath}`);
            } catch (e) {
                logger.error(`[FileSync] Write failed for ${finalPath}`, e);
            }
        }

        this.pendingDownloads.delete(hash);
        this.s3Fallback.clear(hash);
        this.activeDownloads--;
        this.processQueue();
        new Notice(`P2P Sync: Received content for ${hash.substring(0,8)}`);
    }

    /**
     * Adds a file content hash to the download queue if not already present.
     * 
     * @param path The expected logical path for the file.
     * @param hash The content identifier hash.
     * @param metadata Detailed asset metadata from the registry.
     */
    private queueDownload(path: string, hash: string, metadata: any) {
        if (this.pendingDownloads.has(hash)) return;
        if (this.downloadQueue.some(q => q.hash === hash)) return;

        this.downloadQueue.push({ path, hash, metadata });
        this.processQueue();
    }

    /**
     * Orchestrates concurrent downloads, ensuring we don't exceed MAX_CONCURRENT_DOWNLOADS.
     */
    private processQueue() {
        if (this.activeDownloads >= this.MAX_CONCURRENT_DOWNLOADS) return;
        const next = this.downloadQueue.shift();
        if (!next) return;

        this.activeDownloads++;
        this.checkAndDownload(next.path, next.hash, next.metadata);
    }

    /**
     * Logic for deciding how to fetch missing content: P2P, S3, or wait.
     * 
     * @param path File path.
     * @param hash Content hash.
     * @param metadata Asset metadata.
     */
    private checkAndDownload(path: string, hash: string, metadata: AssetRegistryEntry | null) {
        // If metadata is missing, try to re-fetch from registry in case it arrived recently
        if (!metadata) {
            metadata = this.assetRegistry.get(hash) as AssetRegistryEntry;
        }

        // Special handling for Markdown offloading: Handshake directly for the note blob
        if (this.settings.enableMdOffloading && path.endsWith('.md')) {
            const providers = this.prober.getProviders(hash);
            if (providers.length > 0) {
                const conn = this.providerManager.getPeerProvider(providers[0]);
                if (conn) {
                    const nodeId = this.loro.getIDByPath(path) || hash;
                    this.noteBlob.getVV(nodeId).then(vv => {
                        logger.debug(`[FileSync] Requesting Note Sync for ${path} from ${conn.peer.peerId}`);
                        conn.provider.requestNoteSync(nodeId, vv, conn.peer.peerId);
                    });
                }
            }
        }

        // 1. Try P2P Transfer if a provider is already known
        const providers = this.prober.getProviders(hash);
        if (providers.length > 0) {
            const conn = this.providerManager.getPeerProvider(providers[0]);
            if (conn) {
                this.pendingDownloads.add(hash);
                logger.debug(`[FileSync] Requesting content for ${hash.substring(0,8)} from Peer ${conn.peer.peerId}`);
                this.transferAction[conn.strategyId]?.sendRequest(hash, conn.peer.peerId);
                return;
            }
        }

        // 2. Broadcast a probe for owners across the network
        this.prober.broadcastProbe(hash);

        // 3. Falling back to S3 if P2P fails or is slower
        if (metadata && this.s3Fallback.shouldFallbackToS3(hash)) {
            this.pendingDownloads.add(hash);
            this.s3Sync.downloadAsset(hash).then(data => {
                if (data) this.finalizeFile(hash, data);
                else {
                    logger.warn(`[FileSync] S3 Download returned empty for ${hash.substring(0,8)}`);
                    this.pendingDownloads.delete(hash);
                    this.activeDownloads--;
                    this.processQueue();
                }
            }).catch((err) => {
                logger.error(`[FileSync] S3 Download failed for ${hash.substring(0,8)}`, err);
                this.pendingDownloads.delete(hash);
                this.activeDownloads--;
                this.processQueue();
            });
        } else {
            // Keep in queue and wait for probe responses or AssetRegistry sync
            this.activeDownloads--;
            this.downloadQueue.push({ path, hash, metadata });
            
            if (!metadata) {
                logger.debug(`[FileSync] Missing metadata for ${hash.substring(0,8)}. Waiting for AssetRegistry sync or probe response.`);
            }
        }
    }

    /**
     * Handles local vault file changes or additions.
     * Computes the hash and updates the CRDT registry.
     * 
     * @param file The Obsidian TFile that was changed/created.
     */
    async handleLocalFile(file: TFile) {
        // Size Guardrail to prevent sharing massive assets that bog down the P2P connection
        const limit = (this.settings.maxSyncFileSize || 10) * 1024 * 1024;
        if (file.stat.size > limit) {
            logger.warn(`[FileSync] Skipping large asset: ${file.path} (${(file.stat.size / 1024 / 1024).toFixed(1)}MB > ${limit / 1024 / 1024}MB limit).`);
            return;
        }

        try {
            const data = await this.app.vault.readBinary(file);
            const hash = await this.noteBlob.computeHash(new Uint8Array(data));

            // CRDT Registry Update
            const node = this.loro.getOrCreateNode(file.path, false, hash);
            if (node) {
                const nodeIdStr = LoroCore.stringifyID(node.id);
                this.assetRegistry.set(hash, { hash, size: file.stat.size, type: file.extension } as AssetRegistryEntry);
                this.loro.doc.commit();
                // Update local reconciliation cache
                this.reconciler.updateCache(file.path, hash, file.stat.mtime, nodeIdStr);
            }
            
            // If S3 sync is enabled, upload the new asset as a backup
            if (this.settings.enableS3Sync && this.s3Sync) {
                await this.s3Sync.uploadAsset(new Uint8Array(data), file.extension);
            }
        } catch (e) {
            logger.error(`[FileSync] Local process failed: ${file.path}`, e);
        }
    }

    async handleLocalRename(file: TFile, oldPath: string) {
        await this.loro.handleLocalRename(oldPath, file.path);
        await this.handleLocalFile(file);
    }

    /**
     * Retrieves an array of active file transfers for UI consumption.
     * 
     * @returns Array of active transfer objects with progress and filename.
     */
    public getActiveTransfers(): any[] {
        const progress = this.chunkEngine.getTransferProgress();
        return progress.map(p => {
            // Find filename for this hash by looking up nodes in the registry
            const nodeIds = this.reconciler.getNodesByHash(p.hash);
            let filename = 'Unknown Asset';
            if (nodeIds.length > 0) {
                const nodeIdStr = LoroCore.stringifyID(nodeIds[0]);
                const meta = this.loro.vaultRegistry.get(nodeIdStr) as any;
                if (meta) filename = meta.filename;
            }
            return { ...p, filename, status: 'downloading' };
        });
    }

    /**
     * Provides a human-readable summary of transfer status for the Obsidian status bar.
     * 
     * @returns A string summary of active and queued downloads.
     */
    public getStatusSummary(): string {
        const active = this.pendingDownloads.size;
        const queue = this.downloadQueue.length;
        if (active > 0) return `↓ ${active} Files (${queue} queued)`;
        return 'Synced';
    }

    /**
     * Calculates current metadata/asset conflicts found during reconciliation.
     * 
     * @returns Object mapping conflicted paths to conflict details.
     */
    public getConflicts() {
        return this.reconciler.findConflicts(
            this.loro.vaultRegistry,
            (id) => {
                const node = this.loro.tree.getNodeByID(id as any);
                return node ? this.loro.getPath(node) : 'Unknown Path';
            }
        );
    }

    /**
     * Aborts all in-flight downloads and wipes internal transfer state.
     * Use during full plugin reset or critical error recovery.
     */
    public async fullReset() {
        logger.warn('[FileTransfer] Aborting all downloads and clearing reassembly cache...');
        this.pendingDownloads.clear();
        this.downloadQueue = [];
        this.chunkEngine.clearAll();
    }

    public debugState() {
        // ...Existing implementation
    }
}
