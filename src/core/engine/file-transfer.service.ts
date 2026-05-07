import { App, TFile, Notice, debounce } from 'obsidian';
import { logger } from '../../utils/logger';
import { LoroService } from './loro.service';
import { P2PSettings } from '../../settings';
import { S3SyncService } from '../../adapters/storage/s3-sync.service';
import { LoroMap, LoroTreeNode } from 'loro-crdt';
import { AssetRegistryEntry, RegistryMetadata } from '../interfaces/p2p-types';
import { INetworkManager, INetworkAdapter } from '../interfaces/network';
import { DocRepository } from './doc-repository.service';
import { TrysteroAdapter } from '../../adapters/network/trystero-adapter';

// Sub-services
import { VaultReconciler } from '../reconciler/vault-reconciler.service';
import { AssetProber } from './asset-prober.service';
import { ChunkEngine } from './chunk-engine.service';
import { S3FallbackManager } from '../../adapters/storage/s3-fallback.service';
import { LoroCore } from './loro-core';
import { encode, decode } from '@msgpack/msgpack';

/**
 * FileTransferService: The Orchestrator for P2P binary asset synchronization.
 * Follows SOLID principles by delegating logic to focused sub-services.
 */
export class FileTransferService {
    private transferAction: { [key: string]: any } = {};
    private pendingDownloads: Set<string> = new Set();
    private downloadQueue: { path: string, hash: string, metadata: AssetRegistryEntry }[] = [];

    // Sub-service instances
    private prober: AssetProber;
    private chunkEngine: ChunkEngine;
    private s3Fallback: S3FallbackManager;

    // Concurrency control
    private activeDownloads = 0;
    private readonly MAX_CONCURRENT_DOWNLOADS = 5;

    constructor(
        private app: App,
        private loro: LoroService,
        private networkManager: INetworkManager,
        private noteBlob: DocRepository,
        private settings: P2PSettings,
        private s3Sync: S3SyncService,
        private reconciler: VaultReconciler,
        private syncOrchestrator: any // SyncOrchestrator
    ) {
        this.prober = new AssetProber(this.syncOrchestrator);
        this.chunkEngine = new ChunkEngine();
        this.s3Fallback = new S3FallbackManager(settings.enableS3Sync);
    }

    /**
     * Bootstraps the service by setting up internal event listeners and initiating 
     * the initial vault reconciliation scan.
     */
    initialize() {
        if (!this.loro.doc) return;

        this.debouncedReconcile(true);

        setTimeout(() => {
            this.reconciler.proactiveScan(
                (path) => this.loro.getIDByPath(path),
                (file) => this.handleLocalFile(file)
            );
        }, 3000);

        this.loro.events.on('loro:sync-session-complete', () => {
            logger.debug('[FileSync] Loro Sync Session Complete. Triggering full reconciliation.');
            this.debouncedReconcile(true);
        });

        // Track unsubs for cleanup
        this.unsubs.push(this.loro.doc.subscribe(() => this.debouncedReconcile()));

        this.networkManager.onPeerJoin(() => {
            this.setupProviderActions();
            this.debouncedReconcile();
        });

        // Listen for multiplexed discovery probes from SyncOrchestrator
        this.loro.events.on('file:probe-received', (hash: string, peerId: string, adapterId: string) => {
            logger.debug(`[FileSync] Received multiplexed Probe Request for ${hash.substring(0, 8)} from ${peerId} via ${adapterId}`);
            if (this.reconciler.getNodesByHash(hash).length > 0) {
                logger.debug(`[FileSync] Replying to Probe: I HAVE ${hash.substring(0, 8)}`);
                this.syncOrchestrator.replyToProbe(hash, peerId, adapterId);
            }
        });

        this.loro.events.on('file:probe-response-received', (hash: string, loroId: string, peerId: string, adapterId: string) => {
            logger.debug(`[FileSync] Received multiplexed Probe Response: Loro Peer ${loroId} has ${hash.substring(0, 8)} (via ${peerId}/${adapterId})`);
            this.prober.recordProvider(hash, loroId);

            // Prioritize this hash in the queue now that we have a provider
            const index = this.downloadQueue.findIndex(q => q.hash === hash);
            if (index > 0) {
                const item = this.downloadQueue.splice(index, 1)[0];
                this.downloadQueue.unshift(item);
            }

            this.processQueue();
        });

        this.setupProviderActions();
    }

    private unsubs: (() => void)[] = [];

    /**
     * Releases all internal resources and listeners.
     */
    public destroy() {
        logger.info('[FileSync] Destroying FileTransferService...');
        this.unsubs.forEach(unsub => unsub());
        this.unsubs = [];
        this.debouncedReconcile.cancel();
        this.fullReset();
    }

    /**
     * Reconciles the local vault state against the remote Loro tree.
     * Identifies missing binary hashes and adds them to the download queue.
     * 
     * @param full If true, performs a deep bit-level comparison instead of just metadata checks.
     */
    /**
     * Forces an immediate reconciliation pass, skipping the debounce timer.
     */
    public forceReconcile() {
        this.debouncedReconcile(true);
    }

    /**
     * Registers a peer as a known provider for a specific content hash.
     * Called by SyncOrchestrator when processing incoming manifests.
     */
    public registerProvider(hash: string, loroId: string) {
        this.prober.recordProvider(hash, loroId);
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
            const nodeIds = this.reconciler.getNodesByHash(hash);
            
            // Prefer an active node, but fallback to the first one if all are deleted
            const activeNodeId = nodeIds.find(id => {
                const node = this.loro.tree!.getNodeByID(id as any);
                return node && !node.isDeleted();
            }) || nodeIds[0];

            let registryMeta = null;
            let path = 'unknown';

            if (activeNodeId) {
                const nodeIdStr = LoroCore.stringifyID(activeNodeId);
                registryMeta = this.loro.vaultRegistry.get(nodeIdStr) as any;
                
                const node = this.loro.tree!.getNodeByID(activeNodeId as any);
                if (node) {
                    path = this.loro.getPath(LoroCore.stringifyID(node.id));
                    // getPath might return empty string if it's the root or aborted, fallback to unknown
                    if (!path) path = 'unknown';
                }
            }

            // Always queue the download, even if registryMeta is null (prober will handle it)
            this.queueDownload(path, hash, registryMeta);
        }

        // [ROBUSTNESS] Purge stale state for hashes no longer in the tree
        this.downloadQueue = this.downloadQueue.filter(q => this.reconciler.getNodesByHash(q.hash).length > 0);
        for (const hash of Array.from(this.pendingDownloads)) {
            if (this.reconciler.getNodesByHash(hash).length === 0) {
                logger.info(`[FileSync] Aborting pending download for orphaned hash: ${hash.substring(0, 8)}`);
                this.pendingDownloads.delete(hash);
                this.chunkEngine.clear(hash);
                this.activeDownloads = Math.max(0, this.activeDownloads - 1);
            }
        }

        this.processQueue();
    }, 1500, true);

    /**
     * Sets up Trystero/P2P RPC actions ('f-req' and 'f-data') for all active network adapters.
     * Also configures discovery probes for owner identification.
     */
    private setupProviderActions() {
        this.networkManager.getAdapters().forEach(adapter => {
            const room = (adapter as any).getRoom ? (adapter as any).getRoom() : null;
            const adapterId = adapter.id;

            if (room && !this.transferAction[adapterId]) {
                    const [sendRequest, getRequest] = room.makeAction('f-req');
                    const [sendChunk, getChunk] = room.makeAction('f-data');


                    this.transferAction[adapterId] = { 
                        sendRequest: (hash: string, peerId?: string) => sendRequest(encode(hash), peerId), 
                        sendChunk: (payload: any, peerId?: string) => sendChunk(encode(payload), peerId)
                    };

                    getRequest(async (data: any, peerId: string) => {
                        try { this.handleFileRequest(decode(data) as string, peerId, adapterId); } catch(e) { logger.error('FileSync: Req decode fail', e); }
                    });
                    getChunk((data: any, peerId: string) => {
                        try { this.handleFileChunk(decode(data), peerId, adapterId); } catch(e) { logger.error('FileSync: Chunk decode fail', e); }
                    });
                }
        });
    }

    /**
     * Responds to a remote peer's request for a specific binary hash.
     * Segments the file into chunks using ChunkEngine and streams them to the requester.
     * 
     * @param hash The content-hash of the requested file.
     * @param peerId Trystero peer ID of the requester.
     * @param strategyId The network strategy (LAN/MQTT) to use for delivery.
     */
    async handleFileRequest(hash: string, peerId: string, strategyId: string) {
        logger.info(`[FileSync] Received request for ${hash} from ${peerId}`);
        const nodeIds = this.reconciler.getNodesByHash(hash);
        if (nodeIds.length === 0) {
            logger.warn(`[FileSync] Received request for unknown hash: ${hash.substring(0, 8)} from Peer ${peerId}. Metadata desync likely.`);
            return;
        }

        const node = this.loro.tree.getNodeByID(nodeIds[0] as any);
        if (!node) {
            logger.warn(`[FileSync] Node ID ${nodeIds[0]} found in reconciler for hash ${hash.substring(0, 8)} but MIA in Loro Tree.`);
            return;
        }

        const path = this.loro.getPath(LoroCore.stringifyID(node.id));
        logger.debug(`[FileSync] Debug path for hash ${hash.substring(0, 8)}: ${path}`);
        const file = this.app.vault.getAbstractFileByPath(path);
        const isTFile = !!(file && typeof file === 'object' && 'path' in file);
        logger.debug(`[FileSync] Debug file for path ${path}: ${file ? 'FOUND' : 'NOT FOUND'} (isTFile: ${isTFile})`);

        if (isTFile) {
            try {
                const data = await this.app.vault.readBinary(file as any);
                const actions = this.transferAction[strategyId];
                if (!actions) return;

                logger.debug(`[FileSync] Sending ${file.name} (${hash.substring(0, 8)}) to ${peerId} via ${strategyId}`);
                this.chunkEngine.segment(hash, new Uint8Array(data), async (payload) => {
                    try {
                        await actions.sendChunk(payload, peerId);
                    } catch (err) {
                        logger.error(`[FileSync] Failed to send chunk ${payload.index} for ${hash.substring(0, 8)}`, err);
                    }
                });
            } catch (err) {
                logger.error(`[FileSync] Failed to read file for request: ${path}`, err);
            }
        }
    }

    /**
     * Processes an incoming file chunk from a remote peer.
     * If all chunks are received, triggers finalizeFile to write to disk.
     * 
     * @param payload Chunk metadata and binary data.
     * @param peerId Sender's ID.
     * @param strategyId Delivery strategy.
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
     * Writes the successfully reassembled binary data to all nodes associated with a hash.
     * Ensures folder structures exist before writing.
     * 
     * @param hash The content-hash of the file.
     * @param data Full binary data.
     */
    private async finalizeFile(hash: string, data: Uint8Array) {
        logger.info(`[FileSync] Finalizing file ${hash}`);
        const nodeIds = this.reconciler.getNodesByHash(hash);
        if (nodeIds.length === 0) {
            logger.warn(`[FileSync] Finalize aborted: No nodes found for hash ${hash.substring(0, 8)}. Hash might have been orphaned during download.`);
            return;
        }

        // --- Path-at-Finish Logic ---
        for (const nodeId of nodeIds) {
            const node = this.loro.tree.getNodeByID(nodeId as any);
            if (!node || node.isDeleted()) continue;

            const finalPath = this.loro.getPath(LoroCore.stringifyID(node.id));
            const folderPath = finalPath.substring(0, finalPath.lastIndexOf('/'));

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

                // Persist binary in DocRepository snapshot store so getBinary/hasBinary can find it
                await this.noteBlob.storeExternalSnapshot(hash, data);

                this.reconciler.updateCache(finalPath, hash, (this.app.vault.getAbstractFileByPath(finalPath) as TFile).stat.mtime, nodeId);
                logger.info(`[FileSync] Finalized: ${finalPath}`);
            } catch (e) {
                logger.error(`[FileSync] Write failed for ${finalPath}`, e);
            }
        }

        this.pendingDownloads.delete(hash);
        this.s3Fallback.clear(hash);
        this.activeDownloads--;
        this.processQueue();
        // Trigger completion event for tests and UI
        this.loro.events.trigger('file:transfer-complete', { hash });
        
        new Notice(`P2P Sync: Received content for ${hash.substring(0, 8)}`);
    }

    /**
     * Adds a hash to the download queue if not already present or pending.
     */
    public async requestFile(hash: string, peerId: string, adapterId: string, nodeId?: string) {
        if (this.pendingDownloads.has(hash)) return;
        logger.info(`[FileSync] Requesting file ${hash} from ${peerId} (node: ${nodeId})`);
        
        // Record this peer as a provider if we know their Loro ID
        const loroId = this.syncOrchestrator.getLoroId(peerId);
        if (loroId) {
            this.prober.recordProvider(hash, loroId);
        }

        this.queueDownload('unknown', hash, null);
    }

    private queueDownload(path: string, hash: string, metadata: any) {
        if (this.pendingDownloads.has(hash)) return;
        if (this.downloadQueue.some(q => q.hash === hash)) return;

        this.downloadQueue.push({ path, hash, metadata });
        this.processQueue();
    }

    /**
     * Iterates the download queue and starts downloads for hashes that have known providers
     * or are eligible for S3 fallback. For others, it broadcasts discovery probes.
     */
    private processQueue() {
        for (let i = 0; i < this.downloadQueue.length; i++) {
            if (this.activeDownloads >= this.MAX_CONCURRENT_DOWNLOADS) break;
            
            const next = this.downloadQueue[i];
            
            // If metadata is missing, try to re-fetch from vault registry
            if (!next.metadata) {
                const nodeIds = this.reconciler.getNodesByHash(next.hash);
                const activeNodeId = nodeIds.find(id => {
                    const node = this.loro.tree!.getNodeByID(id as any);
                    return node && !node.isDeleted();
                }) || nodeIds[0];

                if (activeNodeId) {
                    const nodeIdStr = LoroCore.stringifyID(activeNodeId);
                    next.metadata = this.loro.vaultRegistry.get(nodeIdStr) as any;
                }
            }

            const providers = this.prober.getProviders(next.hash);
            const providerConn = providers.length > 0 ? this.syncOrchestrator.getPeerProvider(providers[0]) : null;
            const canP2P = !!providerConn;
            const canS3 = next.metadata && this.s3Fallback.shouldFallbackToS3(next.hash);

            if (canP2P || canS3) {
                // Remove from queue and start download
                this.downloadQueue.splice(i, 1);
                i--; // Adjust index after splice
                
                this.activeDownloads++;
                this.pendingDownloads.add(next.hash);

                if (canP2P) {
                    logger.debug(`[FileSync] Requesting content for ${next.hash.substring(0, 8)} from Peer ${providerConn.peer.peerId}`);
                    this.transferAction[providerConn.adapterId]?.sendRequest(next.hash, providerConn.peer.peerId);
                } else if (canS3) {
                    logger.debug(`[FileSync] Requesting content for ${next.hash.substring(0, 8)} from S3`);
                    this.s3Sync.downloadAsset(next.hash).then(data => {
                        if (data) this.finalizeFile(next.hash, data);
                        else {
                            logger.warn(`[FileSync] S3 Download returned empty for ${next.hash.substring(0, 8)}`);
                            this.pendingDownloads.delete(next.hash);
                            this.activeDownloads--;
                            this.downloadQueue.push(next); // Put back to try P2P later
                            this.processQueue();
                        }
                    }).catch(err => {
                        logger.error(`[FileSync] S3 Download failed for ${next.hash.substring(0, 8)}`, err);
                        this.pendingDownloads.delete(next.hash);
                        this.activeDownloads--;
                        this.downloadQueue.push(next); // Put back
                        this.processQueue();
                    });
                }
            } else {
                // Cannot download right now. Broadcast probe to find owners.
                this.prober.broadcastProbe(next.hash);
                
                if (!next.metadata) {
                    logger.debug(`[FileSync] Missing metadata for ${next.path} (${next.hash.substring(0, 8)}). Waiting for AssetRegistry sync or probe response.`);
                }
            }
        }
    }

    /**
     * Scans a local file, computes its content hash, and registers it in the 
     * global AssetRegistry and Loro tree. Triggers S3 upload if enabled.
     */
    async handleLocalFile(file: TFile) {
        // Size Guardrail
        const limit = (this.settings.maxSyncFileSize || 10) * 1024 * 1024;
        if (file.stat.size > limit) {
            logger.warn(`[FileSync] Skipping large asset: ${file.path} (${(file.stat.size / 1024 / 1024).toFixed(1)}MB > ${limit / 1024 / 1024}MB limit).`);
            return;
        }

        try {
            const data = await this.app.vault.readBinary(file);
            const hash = await this.noteBlob.computeHash(new Uint8Array(data));

            // Registry Update (Metadata is now consolidated in vaultRegistry)
            const nodeId = await this.loro.getOrCreateNode(file.path, false);
            if (nodeId) {
                const nodeIdStr = nodeId;
                const currentMeta = this.loro.vaultRegistry.get(nodeIdStr) as any || {};
                
                this.loro.vaultRegistry.set(nodeIdStr, {
                    ...currentMeta,
                    hash,
                    size: file.stat.size
                });

                this.loro.doc.commit();
                this.reconciler.updateCache(file.path, hash, file.stat.mtime, nodeIdStr);
            }

            if (this.settings.enableS3Sync && this.s3Sync) {
                await this.s3Sync.uploadAsset(new Uint8Array(data), file.extension);
            }
        } catch (e) {
            logger.error(`[FileSync] Local process failed: ${file.path}`, e);
        }
    }

    /**
     * Handles physical file renames by updating the Loro CRDT metadata.
     */
    async handleLocalRename(file: TFile, oldPath: string) {
        await this.loro.handleLocalRename(oldPath, file.path);
        await this.handleLocalFile(file);
    }

    /**
     * Returns an array of active transfer progress items for UI display.
     */
    public getActiveTransfers(): any[] {
        const progress = this.chunkEngine.getTransferProgress();
        return progress.map(p => {
            // Find filename for this hash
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
     * Returns a human-readable summary of the current transfer status.
     */
    public getStatusSummary(): string {
        const active = this.pendingDownloads.size;
        const queue = this.downloadQueue.length;
        if (active > 0) return `↓ ${active} Files (${queue} queued)`;
        return 'Synced';
    }

    /**
     * Retrieves all structural or metadata conflicts identified by the reconciler.
     */
    public getConflicts() {
        return this.reconciler.findConflicts(
            this.loro.vaultRegistry,
            (id) => {
                const node = this.loro.tree.getNodeByID(id as any);
                return node ? this.loro.getPath(LoroCore.stringifyID(node.id)) : 'Unknown Path';
            }
        );
    }

    /**
     * Aborts all active transfers and purges internal caches.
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
