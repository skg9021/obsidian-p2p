import { App, TFile, TAbstractFile, debounce, Notice, Plugin } from 'obsidian';
import { LoroTreeNode, LoroText, LoroDoc } from 'loro-crdt';
import { LoroCore } from './loro-core';
import { TreeIndexService } from './tree-index.service';
import { ConflictResolver } from './conflict-resolver';
import { NoteBlobService } from '../note-blob.service';
import { P2PSettings } from '../../settings';
import { logger } from '../logger.service';

/**
 * VaultSyncService: The bridge between Obsidian Vault and Loro Tree.
 */
export class VaultSyncService {
    public isRemoteUpdate: boolean = false;
    private checkpointTimers: Map<string, any> = new Map();
    private LoroTextClass: any;
    private statusBar: HTMLElement | null = null;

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
        private conflict: ConflictResolver,
        private noteBlob: NoteBlobService,
        loroClasses: { LoroText: any }
    ) {
        this.LoroTextClass = loroClasses.LoroText;
    }

    /**
     * Synchronizes the remote Loro CRDT state to the local Obsidian vault.
     * This is a debounced operation that:
     * 1. Resolves semantic conflicts in the Loro tree.
     * 2. Traverses the Loro tree and creates/updates files and folders on disk.
     * 3. Handles Markdown offloading if enabled.
     * 4. Updates the path-to-node ID index cache.
     * 
     * @returns A promise that resolves when the synchronization to disk is complete.
     */
    public applyToDisk = debounce(async () => {
        this.isRemoteUpdate = true;

        // 1. Deterministically resolve collisions in Loro
        await this.conflict.resolveSemanticConflicts();

        const seenPaths = new Set<string>();
        const newNodePathCache = new Map<string, string>();

        try {
            const processNode = async (node: LoroTreeNode, parentPath: string) => {
                const nodeId = LoroCore.stringifyID(node.id);
                const metadata = this.core.vaultRegistry.get(nodeId) as any;

                if (!metadata) {
                    logger.debug(`[VaultSync] Metadata pending for node ${nodeId}. Continuing to children.`);
                    // We DON'T return here, so we can ensure potential children nodes sync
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

                    if (this.settings.enableMdOffloading && isMd) {
                        if (!hash) return;
                        const snapshot = await this.noteBlob.getStoredSnapshot(hash);
                        if (snapshot) {
                            const noteDoc = await this.noteBlob.getDoc(nodeId, snapshot);
                            content = noteDoc.getText('text').toString();
                        } else {
                            return;
                        }
                    } else if (isMd) {
                        const loroText = node.data.get('content') as LoroText;
                        if (!loroText) return;
                        content = loroText.toString();
                        if (content === '' && !this.app.vault.getAbstractFileByPath(fullPath)) return;
                    } else {
                        // Binary file placeholder - ensures folder but doesn't write content
                        // Actual byte transfer is handled by FileTransferService/ChunkEngine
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

            this.index.syncCache(newNodePathCache);
        } catch (e) {
            logger.error("VaultSync Write Error", e);
        } finally {
            setTimeout(() => { this.isRemoteUpdate = false; }, 1000);
        }
    }, 1000, true);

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

        this.core.tree.move((LoroCore.stringifyID(node.id) as any), (newParentId as any) || undefined);

        // Update Registry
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

    public async handleLocalModify(file: TAbstractFile) {
        if (this.isRemoteUpdate || this.isMuted()) return;
        if (!(file instanceof TFile) || file.extension !== 'md') return;

        const content = await this.app.vault.read(file);
        const node = this.getOrCreateNode(file.path, false);
        if (!node) {
            logger.debug(`[VaultSync] Modify ignored: No Loro node found for ${file.path}`);
            return;
        }

        if (this.settings.enableMdOffloading) {
            const noteDoc = await this.noteBlob.getDoc(node.id.toString());
            const text = noteDoc.getText('text');
            if (text.toString() !== content) {
                text.update(content);
                noteDoc.commit();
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

            // Initial Registry Entry
            this.core.vaultRegistry.set(nodeIdStr, {
                filename: name,
                type: isFolder ? 'folder' : 'file',
                peer_id: this.core.doc.peerIdStr,
                lamport: Date.now(),
                hash: hash || ''
            });

            this.index.updateCache(path, nodeIdStr);
        }

        // Update Hash in Registry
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

        if (!isFolder && !node.data.get('content')) {
            const isMd = path.toLowerCase().endsWith('.md');
            if (isMd && !this.settings.enableMdOffloading) {
                node.data.setContainer('content', new this.LoroTextClass());
            }
        }
        return node;
    }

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
                await this.noteBlob.storeExternalSnapshot(hash, snapshot);
            }
            this.checkpointTimers.delete(nodeId);
        }, 5000);

        this.checkpointTimers.set(nodeId, timer);
    }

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

            // Check Exclusion List
            if (file.path.startsWith('.obsidian') || file.path.startsWith('.trash') || file.path.includes('.DS_Store')) {
                continue;
            }

            count++;
            if (count % 50 === 0) {
                this.statusBar.setText(`P2P Indexing: ${Math.round((count / total) * 100)}%`);
                // Yield to UI thread occasionally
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

    public async auditDisk() {
        logger.info('[VaultSync] Starting Offline Audit (Disk Reconciliation)...');
        const allFiles = this.app.vault.getAllLoadedFiles();
        const diskFiles: Map<string, TAbstractFile> = new Map();

        for (const file of allFiles) {
            if (file.path === "/" || file.path.startsWith('.') || file.path.includes('/.')) continue;
            diskFiles.set(file.path, file);
        }

        // 1. Check Loro Registry for missing disk files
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
                    // We don't call handleLocalDelete here.
                    // Instead, FileTransferService's debouncedReconcile will 
                    // see this missing hash and queue a re-download.
                }
            }
        }

        // 2. Check Disk for missing/modified Loro nodes
        for (const [path, file] of diskFiles) {
            const nodeId = this.index.getIDByPath(path);
            const isFolder = !(file instanceof TFile);

            if (!nodeId) {
                // New file created while offline?
                logger.info(`[VaultSync] New offline file found: ${path}. Adding to Loro.`);
                let hash = '';
                if (!isFolder && file instanceof TFile) {
                    const data = await this.app.vault.readBinary(file);
                    hash = await this.noteBlob.computeHash(new Uint8Array(data));
                }
                this.getOrCreateNode(path, isFolder, hash);
                continue;
            }

            // Existing node - check for modifications
            if (!isFolder && file instanceof TFile) {
                const node = this.index.getNodeById(nodeId);
                if (!node || node.isDeleted()) {
                    // CRDT says it should be deleted!
                    logger.warn(`[VaultSync] File "${path}" exists on disk but is DELETED in CRDT. Authoritative delete.`);
                    await this.app.vault.delete(file);
                    continue;
                }

                const metadata = this.core.vaultRegistry.get(nodeId) as any;
                const expectedHash = metadata?.hash;
                const binary = await this.app.vault.readBinary(file);
                const actualHash = await this.noteBlob.computeHash(new Uint8Array(binary));

                if (expectedHash && actualHash !== expectedHash) {
                    logger.warn(`[VaultSync] Hash mismatch for "${path}". (Registry: ${expectedHash.substring(0, 8)}, Disk: ${actualHash.substring(0, 8)})`);

                    if (path.endsWith('.md')) {
                        // Handshake & Merge
                        logger.info(`[VaultSync] Local edit detected in Notepad for "${path}". Registering new local version vector.`);
                        const noteDoc = await this.noteBlob.getDoc(nodeId);
                        const text = noteDoc.getText('text');
                        const physicalContent = await this.app.vault.read(file);

                        if (text.toString() !== physicalContent) {
                            text.update(physicalContent);
                            noteDoc.commit();
                            // Update registry hash to our new version
                            this.core.vaultRegistry.set(nodeId, { ...metadata, hash: actualHash });
                        }
                    } else {
                        // Binary Conflict
                        const conflictPath = path.replace(/(\.[^.]+)$/, ` (Conflict - Local)$1`);
                        logger.warn(`[VaultSync] Binary conflict for "${path}". Renaming local to ${conflictPath}`);
                        await this.app.vault.rename(file, conflictPath);
                        this.getOrCreateNode(conflictPath, false, actualHash);
                        // The original file will be re-downloaded by FileTransferService
                    }
                }
            }
        }

        this.core.doc.commit({ timestamp: Date.now() / 1000 });
        logger.info('[VaultSync] Offline Audit Complete.');
    }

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

    private async ensureFolder(path: string) {
        const parts = path.split('/');
        parts.pop();
        let current = '';
        for (const part of parts) {
            current = current ? `${current}/${part}` : part;
            if (!this.app.vault.getAbstractFileByPath(current)) await this.app.vault.createFolder(current);
        }
    }
}
