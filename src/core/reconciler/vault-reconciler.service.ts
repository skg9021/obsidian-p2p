import { IFileSystem, ISyncableDocument, IVaultWatcher, VaultEvent, INodeMetadata } from '../interfaces';
import { NodeMetadata } from '../../utils/node-metadata';

import { ReconciliationState } from './reconciliation-state';
import { VaultFilter } from './vault-filter';

/**
 * VaultReconciler is the central orchestrator for bidirectional synchronization
 * between the local file system (IFileSystem) and the CRDT document (ISyncableDocument).
 * 
 * It ensures that:
 * 1. Remote CRDT changes are materialized onto the local disk.
 * 2. Local disk changes are converted into CRDT operations.
 * 3. Path collisions are resolved deterministically.
 * 4. Ghost files (orphans) are adopted into the sync state.
 */
export class VaultReconciler {
    private isStableInternal: boolean = true;
    private stabilityCallbacks: (() => void)[] = [];

    constructor(
        private fs: IFileSystem,
        private doc: ISyncableDocument,
        private state: ReconciliationState,
        private filter: VaultFilter,
        private watcher: IVaultWatcher
    ) {
        // Initialize watcher
        this.watcher.onEvent((e) => this.handleLocalEvent(e));
        
        // Initialize remote change listener
        this.doc.onRemoteChange((nodeId) => this.applyToDisk(nodeId));
    }

    public get isStable(): boolean {
        return this.isStableInternal;
    }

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
     */
    public async reconcile(roots: any[], registry: any, getPath: (node: any) => string, full: boolean): Promise<string[]> {
        // For now, return empty to stop build errors.
        // Full binary sync logic should be moved here or to a separate service later.
        return [];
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
        this.state.setCachedMetadata(path, { hash, mtime, size: 0 }); // Size unknown here, but okay for cache update
        if (nodeId) {
            this.state.setMapping(nodeId, path);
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
                // If a node has no filename in registry, it's likely corrupt or special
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
            
            let nodeId = this.state.getIdByPath(currentPath);
            
            if (!nodeId) {
                // Search CRDT children for a node with this filename
                const siblings = parentId ? this.doc.getChildren(parentId) : this.doc.getRoots();
                nodeId = siblings.find(id => this.doc.getMetadata(id)?.filename === name);
                
                if (!nodeId) {
                    // Create new node
                    nodeId = this.doc.createNode(parentId);
                    this.doc.setMetadata(nodeId, NodeMetadata.create(name, isFolder ? 'folder' : 'file'));

                }
                this.state.setMapping(nodeId, currentPath);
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
                        const content = await this.fs.read(event.path);
                        const nodeId = this.state.getIdByPath(event.path);
                        if (nodeId) await this.doc.setText(nodeId, content);
                    }
                    break;

                case 'modify':
                    if (!event.isFolder) {
                        const nodeId = this.state.getIdByPath(event.path);
                        if (nodeId) {
                            const content = await this.fs.read(event.path);
                            await this.doc.setText(nodeId, content);
                        }
                    }
                    break;

                case 'delete':
                    const nodeIdToDelete = this.state.getIdByPath(event.path);
                    if (nodeIdToDelete) {
                        this.doc.deleteNode(nodeIdToDelete);
                        this.doc.deleteMetadata(nodeIdToDelete);
                        this.state.deleteByPath(event.path);
                    }
                    break;

                case 'rename':
                    if (event.oldPath) {
                        const nodeIdToMove = this.state.getIdByPath(event.oldPath);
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

                            
                            this.state.deleteByPath(event.oldPath);
                            this.state.setMapping(nodeIdToMove, event.path);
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
            const allNodes = nodeId ? [nodeId] : this.getAllSyncableNodes();

        for (const nodeId of allNodes) {
            const expectedPath = this.getPath(nodeId);
            const metadata = this.doc.getMetadata(nodeId);
            if (!metadata) continue;

            // 1. Check for Path Collisions
            const actualPath = await this.resolveConflictPath(expectedPath, nodeId);
            
            // 2. Determine if update is needed
            const stats = await this.fs.stat(actualPath);
            const isFolder = metadata.type === 'folder';

            if (!stats) {
                // File/Folder doesn't exist - create it
                if (isFolder) {
                    await this.fs.mkdir(actualPath);
                } else {
                    const content = await this.doc.getText(nodeId);
                    this.watcher.ignoreNext(actualPath);
                    await this.fs.write(actualPath, content);
                }
            } else if (!isFolder) {
                // File exists - check if content differs
                // Using NoteBlob Frontiers logic (simplified here for brevity)
                const remoteContent = await this.doc.getText(nodeId);
                const localContent = await this.fs.read(actualPath);
                
                if (localContent !== remoteContent) {
                    this.watcher.ignoreNext(actualPath);
                    await this.fs.write(actualPath, remoteContent);
                }
            }

            // Update mapping state
            this.state.setMapping(nodeId, actualPath);
        }
        } finally {
            this.setStable(true);
        }
    }

    /**
     * Tie-breaking logic for path collisions.
     * If two nodes want the same path, the "Collision Suffix" is applied to the loser.
     */
    private async resolveConflictPath(path: string, nodeId: string): Promise<string> {
        const existingId = this.state.getIdByPath(path);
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
        if (meta1.hash && meta2.hash && meta1.hash === meta2.hash) return true;

        // Otherwise, if it's a Genesis scenario, check the physical file
        const diskHash = await this.fs.hash(path);
        
        // We compare the disk content against what's in the CRDT (or what we're about to write)
        const content1 = await this.doc.getText(node1);
        const content2 = await this.doc.getText(node2);

        // Note: This is simplified. In a real world, we'd also check mtime/size.
        return content1 === content2 || content1 === (await this.fs.read(path));
    }

    private async deduplicateNode(newNodeId: string, existingNodeId: string): Promise<void> {
        const winner = newNodeId < existingNodeId ? newNodeId : existingNodeId;
        const loser = newNodeId < existingNodeId ? existingNodeId : newNodeId;

        // Delete the loser from CRDT
        await this.doc.transact(() => {
            this.doc.deleteNode(loser);
            this.doc.deleteMetadata(loser);
        });

        // Update local mapping to the winner
        const path = this.state.getPath(loser);
        if (path) {
            this.state.deleteByPath(path);
            this.state.setMapping(winner, path);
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

    /**
     * Audits the entire disk against the CRDT state.
     * Implements "Ghost File Adoption": files on disk with no CRDT state are added.
     */
    public async auditDisk(): Promise<void> {
        const diskItems = await this.fs.listRecursive('');
        
        await this.doc.transact(async () => {
            for (const item of diskItems) {
                if (!this.filter.isSyncable(item.path)) continue;

                let nodeId = this.state.getIdByPath(item.path);
                
                if (!nodeId) {
                    // Ghost File detected - Adopt it
                    nodeId = await this.getOrCreateNode(item.path, item.isFolder);
                    
                    if (!item.isFolder) {
                        const content = await this.fs.read(item.path);
                        const hash = await this.fs.hash(item.path);
                        await this.doc.setText(nodeId, content);
                        this.doc.setMetadata(nodeId, NodeMetadata.create(item.path.split('/').pop()!, 'file', hash));
                    }
                } else {
                    // Existing mapping - check for divergence
                    if (!item.isFolder) {
                        const stats = await this.fs.stat(item.path);
                        const cached = this.state.getCachedMetadata(item.path);
                        
                        if (!cached || cached.mtime !== stats?.mtime || cached.size !== stats?.size) {
                            // Possible divergence - read and update CRDT if needed
                            const content = await this.fs.read(item.path);
                            const remoteContent = await this.doc.getText(nodeId);
                            
                            if (content !== remoteContent) {
                                await this.doc.setText(nodeId, content);
                            }
                            
                            // Update cache to avoid redundant reads
                            if (stats) {
                                this.state.setCachedMetadata(item.path, {
                                    mtime: stats.mtime,
                                    size: stats.size,
                                    hash: '' // Hash omitted for simplicity in this port
                                });
                            }
                        }
                    }
                }
            }
        });
    }
}
