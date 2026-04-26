import { LoroCore } from '../../core/engine/loro-core';
import { ISyncableDocument, INodeMetadata } from '../../core/interfaces';

import { LoroTreeNode } from 'loro-crdt';
import { NoteBlobService } from '../../core/engine/note-blob.service';

/**
 * LoroSyncableDocument: ISyncableDocument implementation using the Loro CRDT library.
 * Manages the Loro Tree and handles fractional indexing for text content.
 */
export class LoroSyncableDocument implements ISyncableDocument {
    /** List of subscribers waiting for remote CRDT change notifications. */
    private changeCallbacks: ((nodeId: string) => void)[] = [];

    constructor(
        private core: LoroCore,
        private noteBlob: NoteBlobService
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

        this.core.doc.subscribe((event) => {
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
        if (node) {
            this.core.tree.move(node.id, parent?.id || undefined);
        }
    }

    public deleteNode(nodeId: string): void {
        const node = this.core.tree.getNodeByID(nodeId as any);
        if (node) {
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

    public async setText(nodeId: string, content: string): Promise<void> {
        const noteDoc = await this.noteBlob.getDoc(nodeId);
        const text = noteDoc.getText('text');
        if (text.toString() !== content) {
            text.update(content);
            noteDoc.commit();

            // Update metadata hash in the registry so peers know content has changed
            const encoder = new TextEncoder();
            const hash = await this.noteBlob.computeHash(encoder.encode(content));
            const meta = this.getMetadata(nodeId);
            if (meta) {
                this.setMetadata(nodeId, { ...meta, hash, mtime: Date.now() });
            }
        }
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
        }
    }

    public getRoots(): string[] {
        const roots = (this.core.tree as any).roots() || [];
        return roots.map((n: LoroTreeNode) => LoroCore.stringifyID(n.id));
    }

    public getChildren(nodeId: string): string[] {
        const node = this.core.tree.getNodeByID(nodeId as any);
        if (!node) return [];
        const children = (node as any).children ? (node.children() || []) : [];
        return children.map((n: LoroTreeNode) => LoroCore.stringifyID(n.id));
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

    public getAllRegistryNodeIds(): string[] {
        return this.core.vaultRegistry.keys();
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
