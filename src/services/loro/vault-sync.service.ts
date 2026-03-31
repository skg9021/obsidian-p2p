import { App, TFile, TAbstractFile, debounce, Notice } from 'obsidian';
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

    // Injected by LoroService Facade
    public onPeersUpdated: () => void = () => {};

    constructor(
        private app: App,
        private settings: P2PSettings,
        private core: LoroCore,
        private index: TreeIndexService,
        private conflict: ConflictResolver,
        private noteBlob: NoteBlobService,
        loroClasses: { LoroText: any }
    ) {
        this.LoroTextClass = loroClasses.LoroText;
    }

    public applyToDisk = debounce(async () => {
        this.isRemoteUpdate = true;
        
        // 1. Deterministically resolve collisions in Loro
        await this.conflict.resolveSemanticConflicts();

        const seenPaths = new Set<string>();
        const newNodePathCache = new Map<string, string>();

        try {
            const processNode = async (node: LoroTreeNode, parentPath: string) => {
                const data = node.data;
                const type = data.get('type') as string || 'file';
                const originalName = data.get('name') as string || 'unnamed';
                
                let fullPath = parentPath ? `${parentPath}/${originalName}` : originalName;
                
                if (seenPaths.has(fullPath)) {
                    logger.warn(`[VaultSync] Unexpected collision for ${fullPath}. Skipping.`);
                    return; 
                }
                
                seenPaths.add(fullPath);
                newNodePathCache.set(fullPath, node.id.toString());

                if (type === 'file') {
                    if (!fullPath.toLowerCase().endsWith('.md')) return;

                    let content = '';
                    const hash = data.get('hash') as string;

                    if (this.settings.enableMdOffloading) {
                        if (!hash) return;
                        const snapshot = await this.noteBlob.getStoredSnapshot(hash);
                        if (snapshot) {
                            const noteDoc = await this.noteBlob.getDoc(node.id.toString(), snapshot);
                            content = noteDoc.getText('text').toString();
                        } else {
                            return; 
                        }
                    } else {
                        const loroText = data.get('content') as LoroText;
                        if (!loroText) return;
                        content = loroText.toString();
                        if (content === '' && !this.app.vault.getAbstractFileByPath(fullPath)) return;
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
                    if (!this.app.vault.getAbstractFileByPath(fullPath)) {
                        await this.app.vault.createFolder(fullPath);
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
        const nodeId = this.index.getIDByPath(oldPath);
        let node: LoroTreeNode | undefined;

        if (!nodeId) {
            node = this.index.findNodeByPath(oldPath);
            if (!node) return this.getOrCreateNode(newPath, false);
            this.index.updateCache(oldPath, node.id.toString());
        } else {
            node = this.index.getNodeById(nodeId);
        }

        if (!node) return;

        const newParentPath = newPath.includes('/') ? newPath.substring(0, newPath.lastIndexOf('/')) : '';
        const newName = newPath.split('/').pop() || 'unnamed';
        let newParentId: string | undefined;

        if (newParentPath) {
            newParentId = this.getOrCreateNode(newParentPath, true)?.id.toString();
        }

        this.core.tree.move((node.id.toString() as any), (newParentId as any) || undefined);
        node.data.set('name', newName);

        this.index.deleteCache(oldPath);
        this.index.updateCache(newPath, node.id.toString());
        this.core.doc.commit({ timestamp: Date.now() / 1000 });
    }

    public async handleLocalDelete(path: string) {
        const nodeId = this.index.getIDByPath(path);
        if (!nodeId) return;

        const node = this.index.getNodeById(nodeId);
        if (!node) return;

        this.core.tree.delete(nodeId as any);
        this.index.deleteCache(path);
        this.core.doc.commit({ timestamp: Date.now() / 1000 });
    }

    public async handleLocalModify(file: TAbstractFile) {
        if (this.isRemoteUpdate) return;
        if (!(file instanceof TFile) || file.extension !== 'md') return;

        const content = await this.app.vault.read(file);
        const node = this.getOrCreateNode(file.path, false);
        if (!node) return;
        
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
                this.core.doc.commit({ timestamp: Date.now() / 1000 });
            }
        }
    }

    public getOrCreateNode(path: string, isFolderArg: boolean, hash?: string): LoroTreeNode | undefined {
        if (!this.core.tree) return undefined;
        
        const cachedId = this.index.getIDByPath(path);
        let node: LoroTreeNode | undefined;

        if (cachedId) node = this.index.getNodeById(cachedId);
        if (!node) {
            node = this.index.findNodeByPath(path);
            if (node) this.index.updateCache(path, node.id.toString());
        }

        const isFolder = path.endsWith('/') || (!path.includes('.') && isFolderArg); 
        const name = path.split('/').pop() || 'unnamed';

        if (!node) {
            const parentPath = path.includes('/') ? path.substring(0, path.lastIndexOf('/')) : '';
            let parentId: string | undefined;
            if (parentPath) parentId = this.getOrCreateNode(parentPath, true)?.id.toString();

            node = this.core.tree.createNode((parentId as any) || undefined);
            const data = node.data;
            data.set('name', name);
            data.set('type', isFolder ? 'folder' : 'file');
            this.index.updateCache(path, node.id.toString());
        }

        const data = node.data;
        if (hash && data.get('hash') !== hash) data.set('hash', hash);

        if (!isFolder && !data.get('content')) {
            const isMd = path.toLowerCase().endsWith('.md');
            if (isMd && !this.settings.enableMdOffloading) {
                data.setContainer('content', new this.LoroTextClass());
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
            
            const data = node.data;
            if (data.get('hash') !== hash) {
                data.set('hash', hash);
                this.core.doc.commit({ timestamp: Date.now() / 1000 });
                await this.noteBlob.storeExternalSnapshot(hash, snapshot);
            }
            this.checkpointTimers.delete(nodeId);
        }, 5000);

        this.checkpointTimers.set(nodeId, timer);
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
