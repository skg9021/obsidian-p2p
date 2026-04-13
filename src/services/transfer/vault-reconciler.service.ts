import { App, TFile, debounce } from 'obsidian';
import { logger } from '../logger.service';
import { LoroService } from '../loro.service';
import { NoteBlobService } from '../note-blob.service';
import { LoroDoc, LoroTree, LoroMap, EphemeralStore, LoroTreeNode } from 'loro-crdt';
import { LoroCore } from '../loro/loro-core';

/**
 * VaultReconciler: Syncs Disk content with Loro Registry.
 * Handles hash computation and O(1) hash-to-node ID mapping.
 */
export class VaultReconciler {
    private hashToNodeId: Map<string, Set<string>> = new Map();
    private localFileHashCache: Map<string, { hash: string, mtime: number }> = new Map();

    constructor(
        private app: App,
        private noteBlob: NoteBlobService
    ) {}

    public getNodesByHash(hash: string): string[] {
        const nodes = this.hashToNodeId.get(hash);
        return nodes ? Array.from(nodes) : [];
    }

    public async reconcile(
        roots: LoroTreeNode[], 
        vaultRegistry: LoroMap, 
        getPath: (node: LoroTreeNode) => string,
        fullScan: boolean = false
    ): Promise<string[]> {
        if (fullScan) {
            this.hashToNodeId.clear();
        }

        const missingHashes: Set<string> = new Set();
        
        const processNode = async (node: LoroTreeNode) => {
            const nodeId = LoroCore.stringifyID(node.id);
            const metadata = vaultRegistry.get(nodeId) as any;
            const path = getPath(node);
            
            if (!metadata) {
                logger.debug(`[VaultReconciler] No metadata for node ${nodeId} at "${path}". Keys in registry: ${Array.from(vaultRegistry.keys()).length}`);
                // Don't log all keys every time, only if it seems like a specific target is missing but registry is populated
                if (Array.from(vaultRegistry.keys()).length > 0 && Math.random() < 0.01) {
                     logger.trace(`[VaultReconciler] Sample Registry Keys: ${Array.from(vaultRegistry.keys()).slice(0, 5).join(', ')}`);
                }
            }
            
            if (metadata && metadata.hash) {
                // Ignore Markdown Notes (handled by CRDT Manifest Handshake)
                if (path.endsWith('.md')) {
                    const children = (node as any).children ? ((node as any).children() || []) : [];
                    for (const child of children) await processNode(child);
                    return;
                }

                const hash = metadata.hash;
                // Update O(1) lookup cache
                let nodes = this.hashToNodeId.get(hash);
                if (!nodes) {
                    nodes = new Set();
                    this.hashToNodeId.set(hash, nodes);
                }
                nodes.add(nodeId);

                // --- Verify Disk ---
                const file = this.app.vault.getAbstractFileByPath(path);
                if (!file || !(file instanceof TFile)) {
                    missingHashes.add(hash);
                } else {
                    const cached = this.localFileHashCache.get(path);
                    if (!cached || cached.mtime !== file.stat.mtime || cached.hash !== hash) {
                        const arrayBuffer = await this.app.vault.readBinary(file);
                        const actualHash = await this.noteBlob.computeHash(new Uint8Array(arrayBuffer));
                        this.localFileHashCache.set(path, { hash: actualHash, mtime: file.stat.mtime });
                        
                        if (actualHash !== hash) {
                             missingHashes.add(hash);
                        }
                    }
                }
            } else if (!metadata) {
                // If metadata is missing, we can't know the hash, but we should NOT stop recursing
                // because children might have metadata (though unlikely in current schema)
            }

            const children = (node as any).children ? ((node as any).children() || []) : [];
            for (const child of children) await processNode(child);
        };

        for (const root of roots) await processNode(root);

        return Array.from(missingHashes);
    }

    public async proactiveScan(getIDByPath: (path: string) => string | undefined, callback: (file: TFile) => Promise<void>) {
        logger.info(`[VaultReconciler] Starting proactive vault scan...`);
        const files = this.app.vault.getFiles();
        let indexed = 0;

        for (const file of files) {
            if (file.path.startsWith('.') || file.path.includes('/.')) continue;

            const cached = this.localFileHashCache.get(file.path);
            if (cached && cached.mtime === file.stat.mtime && getIDByPath(file.path)) {
                continue;
            }

            await callback(file);
            indexed++;

            if (indexed % 30 === 0) {
                await new Promise(resolve => setTimeout(resolve, 0));
            }
        }
        logger.info(`[VaultReconciler] Proactive scan complete. Indexed: ${indexed}`);
    }

    public findConflicts(vaultRegistry: LoroMap, getPath: (nodeId: string) => string): { nodeId: string, path: string, filename: string }[] {
        const conflicts: { nodeId: string, path: string, filename: string }[] = [];
        const entries = vaultRegistry.entries();
        
        for (const [nodeId, meta] of entries) {
            const m = meta as any;
            if (m.filename && m.filename.includes('(Conflict)')) {
                conflicts.push({
                    nodeId: nodeId as string,
                    path: getPath(nodeId as string),
                    filename: m.filename
                });
            }
        }
        return conflicts;
    }

    public updateCache(path: string, hash: string, mtime: number, nodeId?: string) {
        this.localFileHashCache.set(path, { hash, mtime });
        
        if (nodeId) {
            let nodes = this.hashToNodeId.get(hash);
            if (!nodes) {
                nodes = new Set();
                this.hashToNodeId.set(hash, nodes);
            }
            nodes.add(nodeId);
        }
    }

    public deleteCache(path: string) {
        this.localFileHashCache.delete(path);
    }
}
