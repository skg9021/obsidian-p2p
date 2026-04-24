import { App, TFile, TAbstractFile, debounce, Notice, Plugin } from 'obsidian';
import { LoroTreeNode, LoroText, LoroDoc } from 'loro-crdt';
import { LoroCore } from './loro-core';
import { TreeIndexService } from './tree-index.service';
import { NoteBlobService } from '../note-blob.service';
import { P2PSettings } from '../../settings';
import { logger } from '../logger.service';
import { IVaultSyncService, SystemState } from '../interfaces';

/**
 * VaultSyncService: The authoritative bridge between the local Obsidian Vault (physical files) 
 * and the remote Loro Tree (CRDT metadata).
 * 
 * Responsibilities:
 * 1. Synchronizing CRDT changes to disk (applyToDisk).
 * 2. Capturing local vault changes (create/rename/modify/delete) and updating the CRDT.
 * 3. Performing full-vault audits and genesis bootstrapping.
 */
export class VaultSyncService implements IVaultSyncService {
    public isRemoteUpdate: boolean = false;
    private LoroTextClass: any;
    private statusBar: HTMLElement | null = null;

    /**
     * Local cache of file metadata to prevent redundant disk I/O.
     * Maps vault path -> { mtime, size, contentHash }.
     * This cache is local-only and never shared over the network.
     */
    private localFileCache = new Map<string, { mtime: number, size: number, hash: string }>();

    // Batching for local events
    private pendingLocalEvents: boolean = false;
    private batchTimer: any = null;

    // Injected by LoroService Facade
    public onPeersUpdated: () => void = () => { };

    constructor(
        private app: App,
        private plugin: Plugin,
        private settings: P2PSettings,
        private core: LoroCore,
        private index: TreeIndexService,
        private noteBlob: NoteBlobService
    ) {
        // Lightweight constructor
    }

    /**
     * Bootstraps the service with required Loro class references (e.g. LoroText).
     * 
     * @param loroClasses Object containing Loro class definitions.
     */
    public initialize(loroClasses: { LoroText: any }) {
        this.LoroTextClass = loroClasses.LoroText;
    }

    /**
     * Synchronizes the remote Loro CRDT state to the local Obsidian vault.
     * This is a debounced operation (1s) to prevent disk thrashing during high-frequency remote updates.
     * 
     * Workflow:
     * 1. Resolve semantic conflicts (collisions) in the Loro namespace.
     * 2. Traverse the Loro tree and reconcile with physical files/folders.
     * 3. Handle Markdown offloading (Snapshot CAS) if enabled.
     * 4. Wipe and re-populate the path-to-ID local index.
     * 
     * @returns A promise that resolves when the vault perfectly mirrors the CRDT state.
     */
    public applyToDisk = debounce(async () => {
        logger.debug('[VaultSync] applyToDisk() triggered');
        // [GATEKEEPER] Do not allow CRDT -> Disk reconciliation until the system 
        // has fully hydrated IndexedDB and passed Phase 3.
        const bootstrapper = (this.plugin as any).bootstrapper;
        if (bootstrapper?.getStateTracker().getState() < SystemState.READY) {
            logger.warn('[VaultSync] Deferred applyToDisk(): Engine is still booting.');
            return;
        }

        logger.info('[VaultSync] Starting CRDT -> Disk Synchronization...');
        this.isRemoteUpdate = true;

        const seenPaths = new Set<string>();
        const newNodePathCache = new Map<string, string>();

        try {
            /**
             * Recursive helper to walk the Loro Tree and materialize nodes as files/folders.
             */
            const processNode = async (node: LoroTreeNode, parentPath: string) => {
                if (node.isDeleted()) return;
                const nodeId = LoroCore.stringifyID(node.id);
                const metadata = this.core.vaultRegistry.get(nodeId) as any;

                if (!metadata) {
                    logger.debug(`[VaultSync] Metadata pending for node ${nodeId}. Continuing to children.`);
                    // Metadata might still be in flight; we proceed to children but skip processing this node.
                }

                const type = metadata?.type || 'file';
                const originalName = metadata?.filename || 'unnamed';

                let fullPath = parentPath ? `${parentPath}/${originalName}` : originalName;

                if (seenPaths.has(fullPath)) {
                    logger.warn(`[VaultSync] Unexpected collision for ${fullPath}. Skipping.`);
                    return;
                }

                seenPaths.add(fullPath);
                newNodePathCache.set(fullPath, nodeId);

                if (type === 'file') {
                    const isMd = fullPath.toLowerCase().endsWith('.md');
                    let content = '';
                    const hash = metadata?.hash;

                    if (isMd) {
                        // In the new architecture, Markdown history is strictly offloaded to specialized docs.
                        // We load the note doc by nodeId; manifest handshake ensures it's synchronized.
                        const noteDoc = await this.noteBlob.getDoc(nodeId);
                        content = noteDoc.getText('text').toString();
                        if (content === '' && !this.app.vault.getAbstractFileByPath(fullPath)) return;
                    } else {
                        // Binary file placeholder - ensures folder structure exists but doesn't write bytes.
                        // Actual byte transfer (images/PDFs) is handled by FileTransferService.
                        return;
                    }

                    const file = this.app.vault.getAbstractFileByPath(fullPath);
                    if (file instanceof TFile) {
                        const { mtime, size } = file.stat;
                        const cached = this.localFileCache.get(fullPath);

                        // [PHASE 4] Metadata Guard: Skip hashing and reading if mtime/size matches our last known state
                        // and the CRDT content hasn't changed since our last write.
                        if (cached && cached.mtime === mtime && cached.size === size) {
                            const currentContentHash = await this.noteBlob.computeHash(new TextEncoder().encode(content));
                            if (cached.hash === currentContentHash) {
                                return;
                            }
                        }

                        const current = await this.app.vault.read(file);
                        const currentContentHash = await this.noteBlob.computeHash(new TextEncoder().encode(content));

                        if (current !== content && content !== '') {
                            await this.app.vault.modify(file, content);
                            // Refresh cache after write to seal the state
                            const updatedStat = (this.app.vault.getAbstractFileByPath(fullPath) as TFile).stat;
                            this.localFileCache.set(fullPath, {
                                mtime: updatedStat.mtime,
                                size: updatedStat.size,
                                hash: currentContentHash
                            });
                        } else {
                            // Even if content matches, update cache with current disk metadata 
                            // to prevent repeated reads on every heartbeat.
                            this.localFileCache.set(fullPath, {
                                mtime: mtime,
                                size: size,
                                hash: currentContentHash
                            });
                        }
                    } else if (!file) {
                        await this.ensureFolder(fullPath);
                        await this.app.vault.create(fullPath, content);
                        const newFile = this.app.vault.getAbstractFileByPath(fullPath);
                        if (newFile instanceof TFile) {
                            const hash = await this.noteBlob.computeHash(new TextEncoder().encode(content));
                            this.localFileCache.set(fullPath, { mtime: newFile.stat.mtime, size: newFile.stat.size, hash });
                        }
                    }
                } else if (type === 'folder') {
                    try {
                        if (!this.app.vault.getAbstractFileByPath(fullPath)) {
                            await this.app.vault.createFolder(fullPath);
                        }
                    } catch (err) {
                        logger.error(`[VaultSync] Failed to create folder: ${fullPath}`, err);
                    }
                    const children = (node as any).children ? ((node as any).children() || []) : [];
                    for (const child of children) await processNode(child, fullPath);
                }
            };

            const oldPaths = Array.from(this.index.getAllNodePaths().keys());
            const roots = (this.core.tree as any).roots() || [];
            for (const root of roots) await processNode(root, '');

            // [PHASE 5] Deletion Propagation: Identify and remove files/folders on disk that 
            // no longer exist in the CRDT tree.
            const deletedPaths = oldPaths.filter(p => !newNodePathCache.has(p));
            // Sort by length descending to delete children before parents
            deletedPaths.sort((a, b) => b.length - a.length);

            for (const path of deletedPaths) {
                const file = this.app.vault.getAbstractFileByPath(path);
                if (file) {
                    logger.info(`[VaultSync] Trashing ${path} (Removed in CRDT)`);
                    // Respect Obsidian trash settings
                    const useSystemTrash = (this.app.vault as any).getConfig?.('trashOption') === 'system';
                    await this.app.vault.trash(file, useSystemTrash);
                    this.localFileCache.delete(path);
                }
            }

            // Update the global path-to-ID cache with the new materialization
            this.index.syncCache(newNodePathCache);
        } catch (e) {
            logger.error("VaultSync Write Error", e);
        } finally {
            // Delay resetting isRemoteUpdate to catch trailing local events triggered by Obsidian's file system
            setTimeout(() => { this.isRemoteUpdate = false; }, 1000);
            logger.info('[VaultSync] CRDT -> Disk Synchronization Complete.');
            console.log("[applyToDisk]: ", this.core.dumpTree());
        }
    }, 1000, false);

    /**
     * Handles a local file rename or move operation.
     * Updates the Loro Tree structure and Registry metadata accordingly.
     * 
     * @param oldPath The previous path of the file.
     * @param newPath The new destination path.
     */
    public async handleLocalRename(oldPath: string, newPath: string) {
        if (this.isRemoteUpdate || this.isMuted()) return;

        const nodeId = this.index.getIDByPath(oldPath);
        let node: LoroTreeNode | undefined;

        if (!nodeId) {
            node = this.index.findNodeByPath(oldPath);
            if (!node) return this.getOrCreateNode(newPath, false);
            this.index.updateCache(oldPath, LoroCore.stringifyID(node.id));
        } else {
            node = this.index.getNodeById(nodeId);
        }

        if (!node) {
            logger.debug(`[VaultSync] Rename ignored: No Loro node found for ${oldPath}`);
            return;
        }

        const newParentPath = newPath.includes('/') ? newPath.substring(0, newPath.lastIndexOf('/')) : '';
        const newName = newPath.split('/').pop() || 'unnamed';
        const newParentNode = newParentPath ? this.getOrCreateNode(newParentPath, true) : undefined;

        // Perform the move in the CRDT tree
        this.core.tree.move(node.id, newParentNode?.id || undefined);

        // Update Registry metadata (filename change)
        const nodeIdStr = LoroCore.stringifyID(node.id);
        const metadata = (this.core.vaultRegistry.get(nodeIdStr) as any) || {};
        this.core.vaultRegistry.set(nodeIdStr, {
            ...metadata,
            filename: newName
        });

        this.index.deleteCache(oldPath);
        this.localFileCache.delete(oldPath);
        this.index.updateCache(newPath, LoroCore.stringifyID(node.id));
        this.scheduleBatchCommit();
    }

    /**
     * Handles a local file deletion.
     * Removes the node from the Loro Tree and deletes it from the Registry.
     * 
     * @param path The path of the deleted file.
     */
    public async handleLocalDelete(path: string) {
        if (this.isRemoteUpdate || this.isMuted()) return;

        const nodeId = this.index.getIDByPath(path);
        if (!nodeId) return;

        const node = this.index.getNodeById(nodeId);
        if (!node) {
            logger.debug(`[VaultSync] Delete ignored: No Loro node found for ${path}`);
            return;
        }

        this.core.tree.delete(node.id);
        this.core.vaultRegistry.delete(nodeId);
        this.index.deleteCache(path);
        this.localFileCache.delete(path);
        this.scheduleBatchCommit();
    }

    /**
     * Handles a local file modification event.
     * Updates the LoroText content within the CRDT node.
     * 
     * @param file The modified Obsidian file.
     */
    public async handleLocalModify(file: TAbstractFile) {
        if (this.isRemoteUpdate || this.isMuted()) return;
        if (!(file instanceof TFile) || file.extension !== 'md') return;

        const content = await this.app.vault.read(file);
        const node = this.getOrCreateNode(file.path, false);
        if (!node) {
            logger.debug(`[VaultSync] Modify ignored: No Loro node found for ${file.path}`);
            return;
        }

        // In the manifest-handshake architecture, Markdown history is strictly offloaded.
        const noteDoc = await this.noteBlob.getDoc(LoroCore.stringifyID(node.id));
        const text = noteDoc.getText('text');
        const currentContent = text.toString();

        if (currentContent !== content) {
            logger.info(`[VaultSync] Content changed for ${file.path}. Updating CRDT text...`);
            text.update(content);
            noteDoc.commit();
            logger.debug(`[VaultSync] Committed change for ${file.path}. Doc version: ${JSON.stringify(noteDoc.version().toJSON())}`);

            // Update local cache to prevent redundant re-reads during the next audit
            const hash = await this.noteBlob.computeHash(new TextEncoder().encode(content));
            this.localFileCache.set(file.path, {
                mtime: file.stat.mtime,
                size: file.stat.size,
                hash
            });
        }
    }

    /**
     * Retrieves an existing Loro node by its vault path or creates a new one if it doesn't exist.
     * This method handles recursive parent creation, registry metadata initialization, and
     * path-to-ID cache updates.
     * 
     * @param path The relative path of the file or folder within the Obsidian vault.
     * @param isFolderArg A boolean hint indicating if the path represents a folder.
     * @returns The corresponding LoroTreeNode, or undefined if the Loro document is not initialized.
     */
    public getOrCreateNode(path: string, isFolderArg: boolean): LoroTreeNode | undefined {
        if (!this.core.tree) return undefined;

        let node = this.index.getNodeByPath(path);

        const isFolder = path.endsWith('/') || (!path.includes('.') && isFolderArg);
        const name = path.split('/').pop() || 'unnamed';

        if (!node) {
            const parentPath = path.includes('/') ? path.substring(0, path.lastIndexOf('/')) : '';
            const parentNode = parentPath ? this.getOrCreateNode(parentPath, true) : undefined;
            if (parentPath && !parentNode) {
                logger.warn(`[VaultSync] Could not resolve/create parent node for ${path}`);
            }

            node = this.core.tree.createNode(parentNode?.id || undefined);
            const nodeIdStr = LoroCore.stringifyID(node.id);

            // Initial Registry Entry: Ties the Tree Node to its Metadata
            this.core.vaultRegistry.set(nodeIdStr, {
                filename: name,
                type: isFolder ? 'folder' : 'file',
                peer_id: this.core.doc.peerIdStr,
                lamport: Date.now()
            });

            this.index.updateCache(path, nodeIdStr);
        }


        // Ensure LoroText container exists for Markdown files
        if (!isFolder && !node.data.get('content')) {
            const isMd = path.toLowerCase().endsWith('.md');
            // Content is offloaded to NoteBlobService; we don't store it in the tree node data anymore.
        }
        return node;
    }


    /**
     * Performs a one-time "Genesis" bootstrap of the entire vault.
     * Scans every file on disk, computes hashes, and populates the Loro CRDT tree.
     * Used only when the P2P network is first enabled or after a full reset.
     */
    public async bootstrapGenesisVault() {
        logger.info('[VaultSync] Starting Genesis Bootstrap (Indexing & Hashing)...');

        // 1. Reset Local Mappings
        this.index.clearCache();

        // 2. Scan All Files
        const allFiles = this.app.vault.getAllLoadedFiles();

        // Sort by path depth to ensure parents are created before children
        allFiles.sort((a, b) => a.path.split('/').length - b.path.split('/').length);

        if (!this.statusBar) {
            this.statusBar = this.plugin.addStatusBarItem();
        }

        let count = 0;
        const total = allFiles.length;

        for (const file of allFiles) {
            if (file.path === "/") continue;

            // Check Exclusion List (Internal Obsidian files)
            if (file.path.startsWith('.obsidian') || file.path.startsWith('.trash') || file.path.includes('.DS_Store')) {
                continue;
            }

            count++;
            if (count % 50 === 0) {
                this.statusBar.setText(`P2P Indexing: ${Math.round((count / total) * 100)}%`);
                // Yield to UI thread occasionally to prevent UI freeze
                await new Promise(resolve => setTimeout(resolve, 0));
            }

            const isFolder = file instanceof TFile ? false : true;
            this.getOrCreateNode(file.path, isFolder);
        }

        this.core.doc.commit({ timestamp: Date.now() / 1000 });
        this.statusBar.setText('P2P Indexing: Complete');
        setTimeout(() => this.statusBar?.remove(), 3000);
        this.statusBar = null;

        logger.info('[VaultSync] Genesis Bootstrap Complete.');
        console.log(this.core.dumpTree());
    }

    /**
     * Performs an "Offline Audit" of the local vault vs the Loro CRDT.
     * This is the centerpiece of Phase 2 (RECONCILING) in the Bootstrapper.
     * 
     * Responsibilities:
     * 1. Find physical files on disk that are missing from CRDT (adds them).
     * 2. Find CRDT nodes that are missing on disk (marks for re-download).
     * 3. Detect hash mismatches (conflicts) for files that changed while the plugin was disabled.
     */
    public async auditDisk() {
        logger.info('[VaultSync] Starting Offline Audit (Disk Reconciliation)...');
        const allFiles = this.app.vault.getAllLoadedFiles();
        const diskFiles: Map<string, TAbstractFile> = new Map();

        for (const file of allFiles) {
            if (file.path === "/" || file.path.startsWith('.') || file.path.includes('/.')) continue;
            diskFiles.set(file.path, file);
        }

        // 1. Reconcile CRDT Registry -> Disk
        const registryEntries = Array.from(this.core.vaultRegistry.entries());
        for (const [nodeId, meta] of registryEntries) {
            const m = meta as any;
            const node = this.index.getNodeById(nodeId as string);
            if (!node || node.isDeleted()) continue;

            const path = this.index.getPath(node);
            const type = (meta as any)?.type || 'file';

            // SELF-INDEXING: Pre-emptively warm the index during the audit pass
            this.index.updateCache(path, nodeId as string);

            if (!diskFiles.has(path)) {
                if (type === 'folder') {
                    logger.info(`[VaultSync] Folder "${path}" missing on disk. Re-creating...`);
                    await this.ensureFolder(path + '/dummy'); // Helper to ensure parents
                    await this.app.vault.createFolder(path);
                } else {
                    logger.info(`[VaultSync] File "${path}" found in Registry but missing on Disk. Leaving in CRDT for re-sync.`);
                    // We don't call handleLocalDelete here because we assume the remote state is authoritative.
                    // FileTransferService will see the discrepancy during its reconciliation phase and queue a download.
                }
            }
        }

        // 2. Reconcile Disk -> CRDT Registry
        for (const [path, file] of diskFiles) {
            const nodeId = this.index.getIDByPath(path);
            const isFolder = !(file instanceof TFile);

            if (!nodeId) {
                // New file created while offline
                logger.info(`[VaultSync] New offline file found: ${path}. Adding to Loro.`);
                let hash = '';
                if (!isFolder && file instanceof TFile) {
                    const data = await this.app.vault.readBinary(file);
                    hash = await this.noteBlob.computeHash(new Uint8Array(data));
                }
                const newNode = this.getOrCreateNode(path, isFolder);

                // IMPORTANT: Populate NoteBlob text content for dynamically discovered offline notes
                if (!isFolder && newNode && file instanceof TFile && file.extension === 'md') {
                    await this.handleLocalModify(file);
                } else if (!isFolder && file instanceof TFile) {
                    // For non-MD files, just record the hash and metadata
                    this.localFileCache.set(path, { mtime: file.stat.mtime, size: file.stat.size, hash });
                }
                continue;
            }

            // Existing node - check for modifications or authoritative deletes
            if (!isFolder && file instanceof TFile) {
                const node = this.index.getNodeById(nodeId);
                if (!node || node.isDeleted()) {
                    // CRDT says it was deleted remotely while we were offline
                    logger.warn(`[VaultSync] File "${path}" exists on disk but is DELETED in CRDT. Authoritative delete.`);
                    const useSystemTrash = (this.app.vault as any).getConfig?.('trashOption') === 'system';
                    await this.app.vault.trash(file, useSystemTrash);
                    continue;
                }

                // In the structural-only root, we no longer maintain a registry hash.
                // The manifest-based handshake will handle divergence detection later.
                // For now, we just ensure the note is loaded so local metadata can be computed.
                const noteDoc = await this.noteBlob.getDoc(nodeId);

                // Warm cache for existing files to avoid hashing them in the first heartbeat
                const content = noteDoc.getText('text').toString();
                const hash = await this.noteBlob.computeHash(new TextEncoder().encode(content));
                this.localFileCache.set(path, { mtime: file.stat.mtime, size: file.stat.size, hash });
            }
        }

        this.core.doc.commit({ timestamp: Date.now() / 1000 });
        logger.info('[VaultSync] Offline Audit Complete.');
        console.log("[auditDisk]: ", this.core.dumpTree());
    }

    /**
     * Schedules a micro-task to commit local CRDT changes.
     * Prevents multiple sequential edits from generating a flood of tiny Loro commits.
     */
    private scheduleBatchCommit() {
        if (this.batchTimer) clearTimeout(this.batchTimer);
        this.batchTimer = setTimeout(() => {
            this.core.doc.commit({ timestamp: Date.now() / 1000 });
            this.batchTimer = null;
        }, 100);
    }

    private isMuted(): boolean {
        // Placeholder for the "Mute" bridge logic
        return false;
    }

    /**
     * Recursively ensures that all parent directories for a given path exist in the vault.
     * 
     * @param path The full file path (or folder path).
     */
    private async ensureFolder(path: string) {
        const parts = path.split('/');
        parts.pop(); // Remove the filename/last part
        let current = '';
        for (const part of parts) {
            current = current ? `${current}/${part}` : part;
            if (!this.app.vault.getAbstractFileByPath(current)) await this.app.vault.createFolder(current);
        }
    }
}
