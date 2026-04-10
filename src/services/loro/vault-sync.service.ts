import { App, TFile, TAbstractFile, debounce, Notice, Plugin } from 'obsidian';
import { LoroTreeNode, LoroText, LoroDoc } from 'loro-crdt';
import { LoroCore } from './loro-core';
import { TreeIndexService } from './tree-index.service';
import { ConflictResolver } from './conflict-resolver';
import { NoteBlobService } from '../note-blob.service';
import { P2PSettings } from '../../settings';
import { logger } from '../logger.service';
import { IVaultSyncService } from '../interfaces';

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
    private checkpointTimers: Map<string, any> = new Map();
    private LoroTextClass: any;
    private statusBar: HTMLElement | null = null;

    // Batching for local events
    private pendingLocalEvents: boolean = false;
    private batchTimer: any = null;

    // Injected by LoroService Facade
    public onPeersUpdated: () => void = () => { };

    /**
     * Initializes a new instance of the VaultSyncService.
     * Use Pure Dependency Injection to pass core Loro and utility services.
     * 
     * @param app Obsidian App instance.
     * @param plugin Obsidian Plugin instance.
     * @param settings User-configurable plugin settings.
     * @param core The primary Loro CRDT document wrapper.
     * @param index Service for mapping vault paths to Loro Node IDs.
     * @param conflict Service for resolving semantic namespace collisions.
     * @param noteBlob Service for handling offloaded Markdown content.
     */
    constructor(
        private app: App,
        private plugin: Plugin,
        private settings: P2PSettings,
        private core: LoroCore,
        private index: TreeIndexService,
        private conflict: ConflictResolver,
        private noteBlob: NoteBlobService,
        private noteReconciler: any // NoteReconciler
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
        // --- Phase 2 Gate: Note Reconciliation ---
        if (!this.noteReconciler.isReadyForDiskSync()) {
            logger.debug('[VaultSync] Note reconciliation pending. Deferring applyToDisk.');
            // Re-trigger the debounced function to check again in another cycle.
            // This is effectively a polling loop that stops when reconciliation clears.
            this.applyToDisk();
            return;
        }

        // Clean up reconciler state (all resolved or timed out)
        this.noteReconciler.clear();

        this.isRemoteUpdate = true;

        // 1. Deterministically resolve collisions in Loro (e.g. two peers creating same filename)
        await this.conflict.resolveSemanticConflicts();

        const seenPaths = new Set<string>();
        const newNodePathCache = new Map<string, string>();

        try {
            /**
             * Recursive helper to walk the Loro Tree and materialize nodes as files/folders.
             */
            const processNode = async (node: LoroTreeNode, parentPath: string) => {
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

                    // Support for P2P offloading (Notes stored in separate Loro docs)
                    if (this.settings.enableMdOffloading && isMd) {
                        if (!hash) return;
                        const snapshot = await this.noteBlob.getStoredSnapshot(hash);
                        if (snapshot) {
                            const noteDoc = await this.noteBlob.getDoc(nodeId, snapshot);
                            content = noteDoc.getText('text').toString();
                        } else {
                            // Bytes missing locally; wait for FileTransferService to fetch them
                            return;
                        }
                    } else if (isMd) {
                        const loroText = node.data.get('content') as LoroText;
                        if (!loroText) return;
                        content = loroText.toString();
                        if (content === '' && !this.app.vault.getAbstractFileByPath(fullPath)) return;
                    } else {
                        // Binary file placeholder - ensures folder structure exists but doesn't write bytes.
                        // Actual byte transfer (images/PDFs) is handled by FileTransferService.
                        return;
                    }

                    const file = this.app.vault.getAbstractFileByPath(fullPath);
                    if (file instanceof TFile) {
                        const current = await this.app.vault.read(file);
                        if (current !== content && content !== '') {
                            await this.app.vault.modify(file, content);
                        }
                    } else if (!file) {
                        await this.ensureFolder(fullPath);
                        await this.app.vault.create(fullPath, content);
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

            const roots = (this.core.tree as any).roots() || [];
            for (const root of roots) await processNode(root, '');

            // Update the global path-to-ID cache with the new materialization
            this.index.syncCache(newNodePathCache);
        } catch (e) {
            logger.error("VaultSync Write Error", e);
        } finally {
            // Delay resetting isRemoteUpdate to catch trailing local events triggered by Obsidian's file system
            setTimeout(() => { this.isRemoteUpdate = false; }, 1000);
        }
    }, 1000, true);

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
            this.index.updateCache(oldPath, node.id.toString());
        } else {
            node = this.index.getNodeById(nodeId);
        }

        if (!node) {
            logger.debug(`[VaultSync] Rename ignored: No Loro node found for ${oldPath}`);
            return;
        }

        const newParentPath = newPath.includes('/') ? newPath.substring(0, newPath.lastIndexOf('/')) : '';
        const newName = newPath.split('/').pop() || 'unnamed';
        let newParentId: string | undefined;

        if (newParentPath) {
            newParentId = this.getOrCreateNode(newParentPath, true)?.id.toString();
        }

        // Perform the move in the CRDT tree
        this.core.tree.move((LoroCore.stringifyID(node.id) as any), (newParentId as any) || undefined);

        // Update Registry metadata (filename change)
        const nodeIdStr = LoroCore.stringifyID(node.id);
        const metadata = (this.core.vaultRegistry.get(nodeIdStr) as any) || {};
        this.core.vaultRegistry.set(nodeIdStr, {
            ...metadata,
            filename: newName
        });

        this.index.deleteCache(oldPath);
        this.index.updateCache(newPath, node.id.toString());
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

        this.core.tree.delete(nodeId as any);
        this.core.vaultRegistry.delete(nodeId);
        this.index.deleteCache(path);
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

        // Branching logic for Notes Offloading vs Native LoroTree storage
        if (this.settings.enableMdOffloading) {
            const noteDoc = await this.noteBlob.getDoc(node.id.toString());
            const text = noteDoc.getText('text');
            if (text.toString() !== content) {
                text.update(content);
                noteDoc.commit();
                // Schedule a lazy checkpoint to Registry
                this.scheduleCheckpoint(node, noteDoc);
            }
        } else {
            const loroText = node.data.get('content') as LoroText;
            if (loroText && loroText.toString() !== content) {
                loroText.update(content);
                this.scheduleBatchCommit();
            }
        }
    }

    /**
     * Retrieves an existing Loro node by its vault path or creates a new one if it doesn't exist.
     * This method handles recursive parent creation, registry metadata initialization, and
     * path-to-ID cache updates.
     * 
     * @param path The relative path of the file or folder within the Obsidian vault.
     * @param isFolderArg A boolean hint indicating if the path represents a folder.
     * @param hash (Optional) The content-addressable hash (SHA-256) for binary or offloaded files.
     * @returns The corresponding LoroTreeNode, or undefined if the Loro document is not initialized.
     */
    public getOrCreateNode(path: string, isFolderArg: boolean, hash?: string): LoroTreeNode | undefined {
        if (!this.core.tree) return undefined;

        let node = this.index.getNodeByPath(path);

        const isFolder = path.endsWith('/') || (!path.includes('.') && isFolderArg);
        const name = path.split('/').pop() || 'unnamed';

        if (!node) {
            const parentPath = path.includes('/') ? path.substring(0, path.lastIndexOf('/')) : '';
            let parentId: string | undefined;
            if (parentPath) {
                const parentNode = this.getOrCreateNode(parentPath, true);
                if (parentNode) parentId = LoroCore.stringifyID(parentNode.id);
                else logger.warn(`[VaultSync] Could not resolve/create parent node for ${path}`);
            }

            node = this.core.tree.createNode((parentId as any) || undefined);
            const nodeIdStr = LoroCore.stringifyID(node.id);

            // Initial Registry Entry: Ties the Tree Node to its Metadata
            this.core.vaultRegistry.set(nodeIdStr, {
                filename: name,
                type: isFolder ? 'folder' : 'file',
                peer_id: this.core.doc.peerIdStr,
                lamport: Date.now(),
                hash: hash || ''
            });

            this.index.updateCache(path, nodeIdStr);
        }

        // Update Hash in Registry if content has changed locally
        if (hash) {
            const nodeIdStr = LoroCore.stringifyID(node.id);
            const metadata = (this.core.vaultRegistry.get(nodeIdStr) as any) || {};
            if (metadata.hash !== hash) {
                this.core.vaultRegistry.set(nodeIdStr, {
                    ...metadata,
                    hash: hash
                });
            }
        }

        // Ensure LoroText container exists for Markdown files
        if (!isFolder && !node.data.get('content')) {
            const isMd = path.toLowerCase().endsWith('.md');
            if (isMd && !this.settings.enableMdOffloading) {
                node.data.setContainer('content', new this.LoroTextClass());
            }
        }
        return node;
    }

    /**
     * Schedules a lazy checkpoint for an offloaded note.
     * Instead of updating the main Registry on every keystroke, we wait for a 5s pause in typing,
     * compute the final hash of the child doc, and update the parent Tree node's hash.
     * 
     * @param node The parent LoroTreeNode in the global vault tree.
     * @param noteDoc The child LoroDoc containing the note text.
     */
    private scheduleCheckpoint(node: LoroTreeNode, noteDoc: LoroDoc) {
        const nodeId = node.id.toString();
        if (this.checkpointTimers.has(nodeId)) clearTimeout(this.checkpointTimers.get(nodeId));

        const timer = setTimeout(async () => {
            const snapshot = noteDoc.export({ mode: 'snapshot' });
            const hash = await this.noteBlob.computeHash(snapshot);

            const metadata = (this.core.vaultRegistry.get(nodeId) as any) || {};
            if (metadata.hash !== hash) {
                this.core.vaultRegistry.set(nodeId, {
                    ...metadata,
                    hash: hash
                });
                this.core.doc.commit({ timestamp: Date.now() / 1000 });
                // Store the binary bytes in IndexedDB CAS
                await this.noteBlob.storeExternalSnapshot(hash, snapshot);
            }
            this.checkpointTimers.delete(nodeId);
        }, 5000);

        this.checkpointTimers.set(nodeId, timer);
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
            let hash = '';

            if (!isFolder && file instanceof TFile) {
                // Eager Hashing
                try {
                    const content = await this.app.vault.readBinary(file);
                    hash = await this.noteBlob.computeHash(new Uint8Array(content));
                } catch (e) {
                    logger.warn(`Failed to hash ${file.path}:`, e);
                }
            }

            this.getOrCreateNode(file.path, isFolder, hash);
        }

        this.core.doc.commit({ timestamp: Date.now() / 1000 });
        this.statusBar.setText('P2P Indexing: Complete');
        setTimeout(() => this.statusBar?.remove(), 3000);
        this.statusBar = null;

        logger.info('[VaultSync] Genesis Bootstrap Complete.');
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
                this.getOrCreateNode(path, isFolder, hash);
                continue;
            }

            // Existing node - check for modifications or authoritative deletes
            if (!isFolder && file instanceof TFile) {
                const node = this.index.getNodeById(nodeId);
                if (!node || node.isDeleted()) {
                    // CRDT says it was deleted remotely while we were offline
                    logger.warn(`[VaultSync] File "${path}" exists on disk but is DELETED in CRDT. Authoritative delete.`);
                    await this.app.vault.delete(file);
                    continue;
                }

                const metadata = this.core.vaultRegistry.get(nodeId) as any;
                const expectedHash = metadata?.hash;
                const binary = await this.app.vault.readBinary(file);
                const actualHash = await this.noteBlob.computeHash(new Uint8Array(binary));

                // Conflict Detection
                if (expectedHash && actualHash !== expectedHash) {
                    logger.warn(`[VaultSync] Hash mismatch for "${path}". (Registry: ${expectedHash.substring(0, 8)}, Disk: ${actualHash.substring(0, 8)})`);

                    if (path.endsWith('.md')) {
                        // Markdown Conflict: Perform a local merge into the offloaded Loro doc
                        logger.info(`[VaultSync] Local edit detected in Notepad for "${path}". Registering new local version vector.`);
                        const noteDoc = await this.noteBlob.getDoc(nodeId);
                        const text = noteDoc.getText('text');
                        const physicalContent = await this.app.vault.read(file);

                        if (text.toString() !== physicalContent) {
                            text.update(physicalContent);
                            noteDoc.commit();
                            // Update registry hash to our new version; Loro will handle the three-way merge
                            this.core.vaultRegistry.set(nodeId, { ...metadata, hash: actualHash });
                        }
                    } else {
                        // Binary Conflict: Use "Renaming" strategy (Mirroring Dropbox/Conflict files)
                        const conflictPath = path.replace(/(\.[^.]+)$/, ` (Conflict - Local)$1`);
                        logger.warn(`[VaultSync] Binary conflict for "${path}". Renaming local to ${conflictPath}`);
                        await this.app.vault.rename(file, conflictPath);
                        this.getOrCreateNode(conflictPath, false, actualHash);
                        // The original file (at its original path) will be re-downloaded by FileTransferService
                    }
                }
            }
        }

        this.core.doc.commit({ timestamp: Date.now() / 1000 });
        logger.info('[VaultSync] Offline Audit Complete.');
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
