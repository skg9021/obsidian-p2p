import { LoroCore } from '../../core/engine/loro-core';
import { ISyncableDocument, INodeMetadata } from '../../core/interfaces';

import { LoroTreeNode } from 'loro-crdt';
import { NoteBlobService } from '../../core/engine/note-blob.service';

/**
 * LoroSyncableDocument: ISyncableDocument implementation using the Loro CRDT library.
 * Manages the Loro Tree and handles fractional indexing for text content.
 */
export class LoroSyncableDocument implements ISyncableDocument {
    private changeCallbacks: ((nodeId: string) => void)[] = [];

    constructor(
        private core: LoroCore,
        private noteBlob: NoteBlobService
    ) {}

    public get peerId(): string {
        return this.core.peerIdStr;
    }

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
        const result = cb();
        if (result instanceof Promise) await result;
        this.core.doc.commit();
    }

    public onRemoteChange(cb: (nodeId: string) => void): void {
        this.changeCallbacks.push(cb);
    }
}
