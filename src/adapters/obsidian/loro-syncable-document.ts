import { LoroCore } from '../../core/engine/loro-core';
import { ISyncableDocument, INodeMetadata } from '../../core/interfaces';

import { LoroTreeNode } from 'loro-crdt';
import { DocRepository } from '../../core/engine/doc-repository.service';
import { logger } from '../../utils/logger';

/**
 * LoroSyncableDocument: ISyncableDocument implementation using the Loro CRDT library.
 * Manages the Loro Tree and handles fractional indexing for text content.
 */
export class LoroSyncableDocument implements ISyncableDocument {
    /** List of subscribers waiting for remote CRDT change notifications. */
    private changeCallbacks: ((nodeId: string) => void)[] = [];
    private unsubscribeFn: (() => void) | null = null;

    constructor(
        private core: LoroCore,
        private noteBlob: DocRepository
    ) {}

    /**
     * Returns the local Loro PeerID as a string.
     */
    public get peerId(): string {
        return this.core.peerIdStr;
    }

    /**
     * Connects the syncable document to the underlying LoroCore.
     * Subscribes to document updates and triggers change callbacks.
     */
    public initialize(): void {
        // Wire up remote change notifications
        if (!this.core.doc) {
            throw new Error('[LoroSyncableDocument] Cannot initialize: LoroCore.doc is undefined. Ensure LoroCore is initialized first.');
        }

        this.unsubscribeFn = this.core.doc.subscribe((event) => {
            if (event.by === 'local') return;
            // For now, we notify the reconciler of structural changes
            // In a more granular impl, we could filter by path/id
            this.changeCallbacks.forEach(cb => cb('root'));
        });
    }

    public createNode(parentId?: string): string {
        const parent = parentId ? this.core.tree.getNodeByID(parentId as any) : undefined;
        const node = this.core.tree.createNode(parent?.id || undefined);
        return LoroCore.stringifyID(node.id);
    }

    public moveNode(nodeId: string, parentId?: string): void {
        const node = this.core.tree.getNodeByID(nodeId as any);
        const parent = parentId ? this.core.tree.getNodeByID(parentId as any) : undefined;
        if (node && !node.isDeleted()) {
            this.core.tree.move(node.id, parent?.id || undefined);
        }
    }

    public deleteNode(nodeId: string): void {
        const node = this.core.tree.getNodeByID(nodeId as any);
        if (node && !node.isDeleted()) {
            this.core.tree.delete(node.id);
        }
    }

    public getMetadata(nodeId: string): INodeMetadata | undefined {
        return this.core.vaultRegistry.get(nodeId) as INodeMetadata | undefined;
    }

    public setMetadata(nodeId: string, meta: INodeMetadata): void {
        this.core.vaultRegistry.set(nodeId, meta);
    }

    public deleteMetadata(nodeId: string): void {
        this.core.vaultRegistry.delete(nodeId);
    }

    public async getText(nodeId: string): Promise<string> {
        const noteDoc = await this.noteBlob.getDoc(nodeId);
        return noteDoc.getText('text').toString();
    }

    public async setText(nodeId: string, content: string, message?: string): Promise<void> {
        const noteDoc = await this.noteBlob.getDoc(nodeId);
        const text = noteDoc.getText('text');
        if (text.toString() !== content) {
            text.update(content);
            noteDoc.commit({ message });
            
            // In the Pure Structural Root architecture, we NO LONGER update the 
            // structural metadata hash on every text change to avoid network churn.
            // The note-meta (IndexedDB) and manifest handshake handle divergence.
            const meta = this.getMetadata(nodeId);
            if (meta) {
                // We still update mtime so the root document knows the file was touched,
                // but we DO NOT update the hash.
                this.setMetadata(nodeId, { ...meta, mtime: Date.now() });
            }
        }
    }

    public async refreshMetadataHash(nodeId: string): Promise<void> {
        const meta = this.getMetadata(nodeId);
        if (!meta) return;

        let hash: string | undefined = undefined;
        if (meta.type === 'file' && !this.isMarkdown(nodeId)) {
            // For binary, we still fetch the current snapshot hash since they aren't CRDTs
            const data = await this.getBinary(nodeId);
            hash = await this.noteBlob.computeHash(data);
        } else {
            // For markdown, we NO LONGER update the structural root hash.
            // The hash is managed purely in DocRepository via n-manifest.
            return; 
        }

        if (hash && meta.hash !== hash) {
            logger.info(`[LoroSyncableDocument] Updating registry hash for ${nodeId.substring(0, 8)}: ${meta.hash?.substring(0, 8) || 'none'} -> ${hash.substring(0, 8)}`);
            this.setMetadata(nodeId, { ...meta, hash, mtime: Date.now() });
        }
    }

    private isMarkdown(nodeId: string): boolean {
        const meta = this.getMetadata(nodeId);
        return meta?.filename?.toLowerCase().endsWith('.md') ?? true;
    }

    public async getBinary(nodeId: string): Promise<Uint8Array> {
        const meta = this.getMetadata(nodeId);
        if (!meta || !meta.hash) return new Uint8Array(0);
        const snapshot = await this.noteBlob.getStoredSnapshot(meta.hash);
        return snapshot || new Uint8Array(0);
    }

    public async setBinary(nodeId: string, data: Uint8Array): Promise<void> {
        const hash = await this.noteBlob.computeHash(data);
        await this.noteBlob.storeExternalSnapshot(hash, data);
        const meta = this.getMetadata(nodeId);
        if (meta) {
            this.setMetadata(nodeId, { ...meta, hash, mtime: Date.now() });
            this.noteBlob.events.trigger('note:binary-updated', nodeId, hash);
        }
    }

    public async hasBinary(hash: string): Promise<boolean> {
        const snapshot = await this.noteBlob.getStoredSnapshot(hash);
        return !!snapshot;
    }

    public getRoots(): string[] {
        const roots = (this.core.tree as any).roots() || [];
        return roots
            .filter((n: LoroTreeNode) => !n.isDeleted())
            .map((n: LoroTreeNode) => LoroCore.stringifyID(n.id));
    }

    public getChildren(nodeId: string): string[] {
        const node = this.core.tree.getNodeByID(nodeId as any);
        if (!node || node.isDeleted()) return [];
        const children = (node as any).children ? (node.children() || []) : [];
        return children
            .filter((n: LoroTreeNode) => !n.isDeleted())
            .map((n: LoroTreeNode) => LoroCore.stringifyID(n.id));
    }

    public getParent(nodeId: string): string | undefined {
        const node = this.core.tree.getNodeByID(nodeId as any);
        const parent = node?.parent();
        if (!parent) return undefined;
        const parentId = LoroCore.stringifyID(parent.id);
        return parentId === '[NONE]' ? undefined : parentId;
    }

    public async transact(cb: () => Promise<void> | void): Promise<void> {
        await cb();
        this.core.doc.commit();
    }

    public onRemoteChange(cb: (nodeId: string) => void): void {
        this.changeCallbacks.push(cb);
    }

    public offRemoteChange(cb: (nodeId: string) => void): void {
        this.changeCallbacks = this.changeCallbacks.filter(c => c !== cb);
    }

    public destroy(): void {
        if (this.unsubscribeFn) {
            try {
                this.unsubscribeFn();
            } catch (err) {
                logger.error('[LoroSyncableDocument] Error during unsubscription', err);
            }
            this.unsubscribeFn = null;
        }
        this.changeCallbacks = [];
    }

    public getAllRegistryNodeIds(): string[] {
        return Array.from(this.core.vaultRegistry.keys());
    }

    public findNodeByFilename(filename: string, parentId?: string): string | undefined {
        const ids = this.getAllRegistryNodeIds();
        for (const id of ids) {
            const meta = this.getMetadata(id);
            if (meta?.filename === filename) {
                // If parentId is provided, we also check if the node's actual parent in the tree matches
                if (parentId) {
                    const actualParent = this.getParent(id);
                    if (actualParent === parentId) return id;
                } else {
                    return id;
                }
            }
        }
        return undefined;
    }
}
