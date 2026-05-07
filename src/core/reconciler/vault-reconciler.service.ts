import { App, Notice } from 'obsidian';
import { logger } from '../../utils/logger';
import { IDestroyable, IFileSystem, ISyncableDocument, IVaultWatcher, VaultEvent, INodeMetadata, IMappingStorage, ITreeIndexService } from '../interfaces';
import { NodeMetadata } from '../../utils/node-metadata';

import { ReconciliationState } from './reconciliation-state';
import { VaultFilter } from './vault-filter';

const EMPTY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/**
 * VaultReconciler is the central orchestrator for bidirectional synchronization
 * between the local file system (IFileSystem) and the CRDT document (ISyncableDocument).
 */
export class VaultReconciler {
    /** Internal stability flag. False when a reconciliation pass is in progress. */
    private isStableInternal: boolean = true;
    /** Callbacks to be executed once the reconciler reaches a stable state. */
    private stabilityCallbacks: (() => void)[] = [];

    /** IDs of nodes that should bypass the hash guard for the next reconciliation pass. */
    private forceApplyNodes: Set<string> = new Set();

    public forceApply(nodeId: string): void {
        this.forceApplyNodes.add(nodeId);
        logger.debug(`[VaultReconciler] Authorized force apply for node: ${nodeId}`);
    }

    constructor(
        private app: App,
        private fs: IFileSystem,
        public doc: ISyncableDocument,
        private state: ReconciliationState,
        private treeIndex: ITreeIndexService,
        private mappingStorage: IMappingStorage,
        private filter: VaultFilter,
        private watcher: IVaultWatcher
    ) {
        // Initialize watcher
        this.watcher.onEvent((e) => this.handleLocalEvent(e));
    }

    /**
     * Returns true if the reconciler is currently stable (no active disk/CRDT operations).
     */
    public get isStable(): boolean {
        return this.isStableInternal;
    }

    /**
     * Registers a callback to be notified when the reconciler becomes stable.
     * If already stable, the callback is executed immediately.
     */
    public onStabilityChange(cb: () => void): void {
        if (this.isStableInternal) {
            cb();
        } else {
            this.stabilityCallbacks.push(cb);
        }
    }

    private setStable(stable: boolean): void {
        if (this.isStableInternal !== stable) {
            this.isStableInternal = stable;
            if (stable) {
                this.stabilityCallbacks.forEach(cb => cb());
                this.stabilityCallbacks = [];
            }
        }
    }

    // --- Initialization & Bootstrapping ---

    /**
     * Bootstraps the local vault state.
     * Performs a full recursive scan of the disk to identify existing files
     * and reconciles them with the CRDT state (Genesis Scan).
     */
    public async bootstrap(): Promise<void> {
        await this.auditDisk();
        this.watcher.start();
    }

    /**
     * Compatibility alias for bootstrap.
     */
    public async proactiveScan(getIDByPath: (path: string) => any, handleLocalFile: (file: any) => any) {
        await this.bootstrap();
    }

    /**
     * Compatibility method for binary sync reconciliation.
     * Identifies missing binary hashes by comparing the registry against local storage.
     */
    public async reconcile(roots: any[], registry: any, getPath: (node: any) => string, full: boolean): Promise<string[]> {
        const missingHashes: Set<string> = new Set();
        const doc = this.doc;

        // registry can be a LoroMap or a plain object (manifest)
        const entries: any[] = (registry && typeof registry.entries === 'function') 
            ? Array.from(registry.entries()) 
            : Object.entries(registry || {});

        for (const [nodeId, metaRaw] of entries) {
            const meta = metaRaw as INodeMetadata;
            if (meta && meta.type === 'file' && meta.hash) {
                // Ensure the reconciler tracks this nodeId/hash mapping even if it's remote
                // This allows FileTransferService to resolve the nodeId for missing hashes
                (this.state as any).trackHash(meta.hash, nodeId);

                const exists = await doc.hasBinary(meta.hash);
                if (!exists) {
                    missingHashes.add(meta.hash);
                }
            }
        }
         if (missingHashes.size > 0) {
            logger.info(`[VaultReconciler] Found ${missingHashes.size} missing binary hashes.`);
        }

        return Array.from(missingHashes);
    }

    /**
     * Retrieves all NodeIDs associated with a specific content hash.
     */
    public getNodesByHash(hash: string): string[] {
        return this.state.getNodesByHash(hash);
    }

    /**
     * Updates the local cache for a specific path, mapping it to a hash and mtime.
     */
    public updateCache(path: string, hash: string, mtime: number, nodeId?: string) {
        this.state.setCachedMetadata(path, { hash, mtime, size: 0 }, nodeId); 
        if (nodeId) {
            this.treeIndex.updateCache(path, nodeId);
        }
    }

    /**
     * Finds structural or content conflicts between nodes.
     */
    public findConflicts(registry: any, getPath: (id: string) => string): any[] {
        // Basic implementation for now to satisfy types
        return [];
    }

    /**
     * Resolves a NodeID to its current disk path by traversing the CRDT tree.
     */
    public getPath(nodeId: string): string {
        const parts: string[] = [];
        let currentId: string | undefined = nodeId;
        
        while (currentId) {
            const meta = this.doc.getMetadata(currentId);
            const name = meta?.filename;
            if (name) {
                parts.unshift(name);
            } else {
                break;
            }
            
            currentId = this.doc.getParent(currentId);
        }
        return parts.join('/');
    }

    /**
     * Deterministically finds or creates a CRDT node for a given disk path.
     */
    public async getOrCreateNode(path: string, isFolder: boolean): Promise<string> {
        const parts = path.split('/');
        let parentId: string | undefined = undefined;

        for (let i = 0; i < parts.length; i++) {
            const currentPath = parts.slice(0, i + 1).join('/');
            const name = parts[i];
            
            let nodeId = this.treeIndex.getIDByPath(currentPath);
            
            if (!nodeId) {
                // Search the global registry for a node with this filename and parent
                // This ensures we adopt existing nodes even if the tree structure hasn't synced yet
                nodeId = this.doc.findNodeByFilename(name, parentId);
                
                if (!nodeId) {
                    // Create new node only if no match found in registry
                    nodeId = this.doc.createNode(parentId);
                    this.doc.setMetadata(nodeId, NodeMetadata.create(name, isFolder ? 'folder' : 'file'));
                }
                this.treeIndex.updateCache(currentPath, nodeId);
            }
            parentId = nodeId;
        }

        return parentId!;
    }

    // --- Placeholder Handlers (to be implemented in next steps) ---

    /**
     * Processes a local file system event and updates the CRDT document.
     * 
     * @param event The event details (create, modify, rename, delete).
     */
    public async handleLocalEvent(event: VaultEvent) {
        if (!this.filter.isSyncable(event.path)) return;

        await this.doc.transact(async () => {
            switch (event.type) {
                case 'create':
                    await this.getOrCreateNode(event.path, event.isFolder);
                    if (!event.isFolder) {
                        const isMarkdown = event.path.toLowerCase().endsWith('.md');
                        const nodeId = this.treeIndex.getIDByPath(event.path);
                        if (nodeId) {
                            if (isMarkdown) {
                                const content = await this.fs.read(event.path);
                                await this.doc.setText(nodeId, content);
                            } else {
                                const content = await this.fs.readBinary(event.path);
                                await this.doc.setBinary(nodeId, content);
                            }
                        }
                    }
                    break;

                case 'modify':
                    if (!event.isFolder) {
                        const nodeId = this.treeIndex.getIDByPath(event.path);
                        if (nodeId) {
                            const isMarkdown = event.path.toLowerCase().endsWith('.md');
                            if (isMarkdown) {
                                const content = await this.fs.read(event.path);
                                await this.doc.setText(nodeId, content);
                            } else {
                                const content = await this.fs.readBinary(event.path);
                                await this.doc.setBinary(nodeId, content);
                            }
                        }
                    }
                    break;

                case 'delete':
                    const nodeIdToDelete = this.treeIndex.getIDByPath(event.path);
                    if (nodeIdToDelete) {
                        // RECURSIVE PRUNING: Cleanup all descendants from registries, cache, and mappings
                        await this.recursivelyCleanupMapping(nodeIdToDelete);
                        
                        // Delete the root node itself from CRDT
                        this.doc.deleteNode(nodeIdToDelete);
                    }
                    break;

                case 'rename':
                    if (event.oldPath) {
                        const nodeIdToMove = this.treeIndex.getIDByPath(event.oldPath);
                        if (nodeIdToMove) {
                            const newParentPath = event.path.includes('/') 
                                ? event.path.substring(0, event.path.lastIndexOf('/')) 
                                : '';
                            const newParentId = newParentPath 
                                ? await this.getOrCreateNode(newParentPath, true) 
                                : undefined;

                            this.doc.moveNode(nodeIdToMove, newParentId);
                            const newName = event.path.split('/').pop()!;
                            const meta = this.doc.getMetadata(nodeIdToMove);
                            if (meta) {
                                this.doc.setMetadata(nodeIdToMove, { ...meta, filename: newName, mtime: Date.now() });
                            }

                            
                            this.treeIndex.deleteCache(event.oldPath);
                            this.treeIndex.updateCache(event.path, nodeIdToMove);
                        }
                    }
                    break;
            }
        });
    }

    /**
     * Processes a remote change from the CRDT and applies it to the local disk.
     * Handles deterministic path collision suffixing if necessary.
     * 
     * @param nodeId The unique ID of the node that changed in the CRDT.
     */
    public async applyToDisk(nodeId?: string): Promise<void> {
        this.setStable(false);
        try {
            const isFullScan = !nodeId || nodeId === 'root';
            const allNodes = isFullScan ? this.getAllSyncableNodes() : [nodeId!];
            const processedIds = new Set<string>();

            // Phase 1: Apply Updates/Creates for all active nodes
            for (const id of allNodes) {
                const metadata = this.doc.getMetadata(id);
                if (!metadata) {
                    logger.debug(`[VaultReconciler] applyToDisk: Skipping node ${id} (no metadata)`);
                    continue; // Skip deleted nodes in this pass
                }

                processedIds.add(id);
                const expectedPath = this.getPath(id);

                // 1. Check for Path Collisions
                const actualPath = await this.resolveConflictPath(expectedPath, id);

                // Detect rename/move to trigger recursive path update for descendants
                const oldPath = this.treeIndex.getCachedPath(id);
                const hasMoved = oldPath && oldPath !== actualPath;

                // Update mapping state EARLY so index is always correct even if write is skipped
                this.treeIndex.updateCache(actualPath, id);

                // If a folder was moved, we must recursively update all descendant paths in the index
                if (hasMoved && metadata.type === 'folder') {
                    await this.updateDescendantPaths(id);
                }

                // 2. Determine if update is needed
                const stats = await this.fs.stat(actualPath);
                const isFolder = metadata.type === 'folder';
                const isMarkdown = actualPath.toLowerCase().endsWith('.md');

                // --- HASH GUARD & BINARY SUPPORT ---
                if (!isFolder) {
                    // Fetch content from CRDT
                    const remoteContent = isMarkdown ? await this.doc.getText(id) : await this.doc.getBinary(id);
                    const isEmptyContent = isMarkdown ? (remoteContent as string) === '' : (remoteContent as Uint8Array).length === 0;
                    
                    // Shadow Node Guard: If metadata expects a hash but CRDT is empty, wait for content sync
                    if (metadata.hash && metadata.hash !== EMPTY_HASH && isEmptyContent) {
                        logger.info(`[VaultReconciler] Skipping write for ${actualPath}: Shadow node detected (metadata has hash but content is empty). Waiting for n-upd.`);
                        continue;
                    }

                    // We no longer strictly verify actualHash === metadata.hash here.
                    // In the Pure Structural Root architecture, the CRDT NoteBlob handles text merging.
                    // A CRDT merge produces a new actualHash that will inherently not match the stale metadata.hash.
                    // The NoteBlob is the source of truth, so we proceed to write to disk.

                    if (!stats) {
                        // File doesn't exist - create it
                        this.watcher.ignoreNext(actualPath);
                        if (isMarkdown) {
                            await this.fs.write(actualPath, remoteContent as string);
                        } else {
                            await this.fs.writeBinary(actualPath, remoteContent as Uint8Array);
                        }
                    } else {
                        // File exists - check if content differs
                        const localContent = isMarkdown ? await this.fs.read(actualPath) : await this.fs.readBinary(actualPath);
                        
                        const contentsMatch = isMarkdown 
                            ? localContent === remoteContent 
                            : this.buffersEqual(localContent as Uint8Array, remoteContent as Uint8Array);

                        if (!contentsMatch) {
                            this.watcher.ignoreNext(actualPath);
                            if (isMarkdown) {
                                await this.fs.write(actualPath, remoteContent as string);
                            } else {
                                await this.fs.writeBinary(actualPath, remoteContent as Uint8Array);
                            }
                        }
                    }
                } else if (!stats) {
                    // Folder doesn't exist - create it
                    await this.fs.mkdir(actualPath);
                }

                // 5. Cleanup Force Apply
                this.forceApplyNodes.delete(id);
            }

            // Phase 2: Cleanup Phase (Process Deletions)
            if (isFullScan) {
                // Bulk scan: Find all mappings in our memory that are no longer in the active CRDT tree
                const allMappings = await this.mappingStorage.getAllMappings();
                for (const [path, id] of allMappings.entries()) {
                    if (!processedIds.has(id)) {
                        await this.handleRemoteDelete(id);
                    }
                }
            } else if (nodeId && nodeId !== 'root' && !this.doc.getMetadata(nodeId)) {
                // Specific node was deleted
                await this.handleRemoteDelete(nodeId);
            }
        } finally {
            this.setStable(true);
        }
    }

    /**
     * Handles the removal of a file/folder from the local disk when it is deleted in the CRDT.
     * Uses the Obsidian trash for safety.
     */
    private async handleRemoteDelete(nodeId: string): Promise<void> {
        // Find path by ID from mapping storage
        const allMappings = await this.mappingStorage.getAllMappings();
        let path: string | undefined;
        for (const [p, id] of allMappings.entries()) {
            if (id === nodeId) {
                path = p;
                break;
            }
        }
        
        if (!path) return;

        try {
            // Option C: Check if it's the active file and notify the user
            if (this.app?.workspace) {
                const activeFile = this.app.workspace.getActiveFile();
                if (activeFile && activeFile.path === path) {
                    new Notice(`Note "${activeFile.name}" was deleted by a peer and moved to trash.`);
                }
            }

            // Check if it still exists on disk
            if (await this.fs.exists(path)) {
                // Echo suppression: Ignore the filesystem event we are about to trigger
                this.watcher.ignoreNext(path);
                try {
                    await this.fs.delete(path);
                } catch (deleteErr: any) {
                    // Race condition: file disappeared between exists() and delete()
                    if (deleteErr?.code === 'ENOENT' || deleteErr?.message?.includes('ENOENT')) {
                        logger.info(`[VaultReconciler] File already gone during deletion: ${path}. Proceeding with cleanup.`);
                    } else {
                        throw deleteErr;
                    }
                }
            }

            // Success - clean up the mapping, registry, and any errors
            // RECURSIVE PRUNING: Cleanup descendants if this is a folder
            await this.recursivelyCleanupMapping(nodeId);
            this.state.clearError(nodeId);
        } catch (err) {
            // Silent Retry Strategy: Mark as error and wait for the next safety scan
            logger.error(`[VaultReconciler] Failed to trash file: ${path}. Marking for retry.`, err);
            this.state.setError(nodeId);
        }
    }

    /**
     * Tie-breaking logic for path collisions.
     * If two nodes want the same path, the "Collision Suffix" is applied to the loser.
     */
    private async resolveConflictPath(path: string, nodeId: string): Promise<string> {
        const existingId = this.treeIndex.getIDByPath(path);
        if (!existingId || existingId === nodeId) return path;

        // --- Genesis Deduplication ---
        if (await this.shouldDeduplicate(nodeId, existingId, path)) {
            await this.deduplicateNode(nodeId, existingId);
            return path;
        }

        // Deterministic tie-break: Lexicographical comparison of NodeIDs
        if (nodeId < existingId) {
            // ... (We win, existingId moves)
            return path;
        } else {
            // We lose, we must take a suffix
            const suffix = ` (Conflict ${nodeId.substring(0, 4)})`;
            return path.replace(/(\.[^.]+$|$)/, `${suffix}$1`);
        }
    }

    private async shouldDeduplicate(node1: string, node2: string, path: string): Promise<boolean> {
        const meta1 = this.doc.getMetadata(node1);
        const meta2 = this.doc.getMetadata(node2);
        if (!meta1 || !meta2 || meta1.type !== meta2.type) return false;
        if (meta1.type === 'folder') return true; // Folders with same path are always deduplicated

        // Check content identity
        // If we have hashes in metadata, use them
        if (meta1.hash && meta2.hash) {
            return meta1.hash === meta2.hash;
        }

        // Otherwise, if it's a Genesis scenario, check the physical file
        const diskHash = await this.fs.hash(path);
        
        // We compare the disk content against what's in the CRDT (or what we're about to write)
        const content1 = await this.doc.getText(node1);
        const content2 = await this.doc.getText(node2);

        // Note: This is simplified. In a real world, we'd also check mtime/size.
        return content1 === content2 || content1 === (await this.fs.read(path));
    }

    private async deduplicateNode(node1: string, node2: string): Promise<void> {
        const meta1 = this.doc.getMetadata(node1);
        const meta2 = this.doc.getMetadata(node2);

        let winner: string;
        let loser: string;

        // --- Quality-Based Tie-Breaking ---
        // 1. Preference: Node with a content hash (not a "Phantom")
        if (meta1?.hash && !meta2?.hash) {
            winner = node1;
            loser = node2;
        } else if (!meta1?.hash && meta2?.hash) {
            winner = node2;
            loser = node1;
        } else if ((meta1?.mtime || 0) !== (meta2?.mtime || 0)) {
            // 2. Preference: Most recent mtime
            if ((meta1?.mtime || 0) > (meta2?.mtime || 0)) {
                winner = node1;
                loser = node2;
            } else {
                winner = node2;
                loser = node1;
            }
        } else {
            // 3. Fallback: Deterministic Lexicographical ID
            winner = node1 < node2 ? node1 : node2;
            loser = node1 < node2 ? node2 : node1;
        }

        logger.info(`[VaultReconciler] Deduplicating path collision. Winner: ${winner}, Loser: ${loser} (deleted)`);

        // Delete the loser from CRDT
        await this.doc.transact(async () => {
            // RECURSIVE PRUNING: Cleanup descendants if the loser is a folder
            await this.recursivelyCleanupMapping(loser);
            
            this.doc.deleteNode(loser);
            this.doc.deleteMetadata(loser);
        });

        // Update local mapping to the winner
        const allMappings = await this.mappingStorage.getAllMappings();
        let path: string | undefined;
        for (const [p, id] of allMappings.entries()) {
            if (id === loser) {
                path = p;
                break;
            }
        }
        
        if (path) {
            this.treeIndex.deleteCache(path);
            this.treeIndex.updateCache(path, winner);
        }
    }

    /**
     * Recursively removes NodeID <-> Path mappings and VaultRegistry entries
     * for a node and all of its descendants. Essential for deterministic pruning
     * of deleted folders.
     */
    private async recursivelyCleanupMapping(nodeId: string): Promise<void> {
        const allMappings = await this.mappingStorage.getAllMappings();
        
        // 1. Find the root path for this nodeId
        let rootPath: string | undefined;
        for (const [path, id] of allMappings.entries()) {
            if (id === nodeId) {
                rootPath = path;
                break;
            }
        }

        if (!rootPath) return;

        // 2. Identify all paths that are either the node itself or its descendants
        const targets: { path: string, id: string }[] = [];
        for (const [path, id] of allMappings.entries()) {
            if (path === rootPath || path.startsWith(rootPath + '/')) {
                targets.push({ path, id });
            }
        }

        // 3. Cleanup all identified targets
        for (const target of targets) {
            // Delete from registry metadata
            await this.doc.deleteMetadata(target.id);
            
            // Delete from path mapping cache
            this.treeIndex.deleteCache(target.path);
            
            // Delete from state (handles both memory and persistent storage)
            this.state.deleteCachedMetadata(target.path);
            this.state.deleteByPath(target.path);
        }
    }


    private getAllSyncableNodes(): string[] {
        const nodes: string[] = [];
        const walk = (id: string) => {
            nodes.push(id);
            const children = this.doc.getChildren(id);
            children.forEach(walk);
        };
        this.doc.getRoots().forEach(walk);
        return nodes;
    }

    private async computeTextHash(text: string): Promise<string> {
        const encoder = new TextEncoder();
        const data = encoder.encode(text);
        return this.computeBinaryHash(data);
    }

    private async computeBinaryHash(data: Uint8Array): Promise<string> {
        const hashBuffer = await crypto.subtle.digest('SHA-256', data as any);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    }

    private buffersEqual(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
        if (a === b) return true;
        if (!a || !b) return false;
        if (a.byteLength !== b.byteLength) return false;
        for (let i = 0; i < a.byteLength; i++) {
            if (a[i] !== b[i]) return false;
        }
        return true;
    }

    /**
     * Recursively updates path mappings for all descendants of a folder.
     * Use this when a parent folder is renamed or moved.
     */
    private async updateDescendantPaths(nodeId: string): Promise<void> {
        const children = (this.doc.getChildren(nodeId) || []);
        for (const childId of children) {
            const expectedPath = this.getPath(childId);
            const actualPath = await this.resolveConflictPath(expectedPath, childId);
            
            this.treeIndex.updateCache(actualPath, childId);
            
            const meta = this.doc.getMetadata(childId);
            if (meta?.type === 'folder') {
                await this.updateDescendantPaths(childId);
            }
        }
    }

    /**
     * Audits the entire disk against the CRDT state.
     * Implements "Ghost File Adoption": files on disk with no CRDT state are added.
     */
    public async auditDisk(): Promise<void> {
        const diskItems = await this.fs.listRecursive('');
        
        await this.doc.transact(async () => {
            for (const item of diskItems) {
                if (!this.filter.isSyncable(item.path)) continue;

                let nodeId = this.treeIndex.getIDByPath(item.path);
                
                if (!nodeId) {
                    // Ghost File detected - Adopt it
                    nodeId = await this.getOrCreateNode(item.path, item.isFolder);
                    
                    if (!item.isFolder) {
                        const isMarkdown = item.path.toLowerCase().endsWith('.md');
                        const hash = await this.fs.hash(item.path);
                        const currentMeta = this.doc.getMetadata(nodeId);

                        // Only adopt content if local is actually different or remote is empty
                        // This prevents overwriting newer remote text with stale local text on first boot
                        const remoteHash = currentMeta?.hash;

                        if (!remoteHash || remoteHash === EMPTY_HASH || remoteHash === null) {
                            if (isMarkdown) {
                                const content = await this.fs.read(item.path);
                                await this.doc.setText(nodeId, content);
                            } else {
                                const content = await this.fs.readBinary(item.path);
                                await this.doc.setBinary(nodeId, content);
                            }
                            this.doc.setMetadata(nodeId, NodeMetadata.create(item.path.split('/').pop()!, 'file', hash));
                        } else {
                            logger.info(`[VaultReconciler] Adopting existing CRDT node ${nodeId} for disk path ${item.path}. Preserving remote hash: ${remoteHash}`);
                        }
                    }
                } else {
                    // Existing mapping - check for divergence
                    if (!item.isFolder) {
                        const stats = await this.fs.stat(item.path);
                        const cached = this.state.getCachedMetadata(item.path);
                        
                        if (!cached || cached.mtime !== stats?.mtime || cached.size !== stats?.size) {
                            // Possible divergence - read and update CRDT if needed
                            const isMarkdown = item.path.toLowerCase().endsWith('.md');
                            const hash = await this.fs.hash(item.path);
                            const currentMeta = this.doc.getMetadata(nodeId);

                            if (hash !== currentMeta?.hash) {
                                // Only update CRDT if the local file is actually newer or remote is null
                                const remoteMtime = currentMeta?.mtime || 0;
                                const localMtime = stats?.mtime || Date.now();

                                if (localMtime >= remoteMtime || !currentMeta?.hash) {
                                    if (isMarkdown) {
                                        const content = await this.fs.read(item.path);
                                        await this.doc.setText(nodeId, content);
                                    } else {
                                        const content = await this.fs.readBinary(item.path);
                                        await this.doc.setBinary(nodeId, content);
                                    }
                                    // Use merge strategy for metadata update
                                    this.doc.setMetadata(nodeId, {
                                        ...NodeMetadata.create(item.path.split('/').pop()!, 'file', hash),
                                        ctime: currentMeta?.ctime || Date.now()
                                    });
                                }
                            }
                            
                            // Update cache to avoid redundant reads
                            if (stats) {
                                this.state.setCachedMetadata(item.path, {
                                    mtime: stats.mtime,
                                    size: stats.size,
                                    hash: hash
                                }, nodeId);
                            }
                        }
                    }
                }
            }
        });
    }
    /**
     * Releases reconciliation resources.
     */
    public async destroy(): Promise<void> {
        this.watcher.stop();
        this.stabilityCallbacks = [];
        
        // Also call destroy on sub-services if they support it
        if (typeof (this.watcher as any).destroy === 'function') {
            (this.watcher as any).destroy();
        }
    }
}
