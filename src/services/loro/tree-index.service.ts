import { LoroTreeNode } from 'loro-crdt';
import { LoroCore } from './loro-core';
import { P2PSettings } from '../../settings';

/**
 * TreeIndexService: Handles bidirectional mapping between disk path and Loro Node IDs.
 */

//TODO: Redundancy of localPathCache and findNodeByPath
export class TreeIndexService {
    // Non-synced cache for fast path -> nodeId (string) lookup
    private localPathCache: Map<string, string> = new Map();

    constructor(private core: LoroCore, private settings: P2PSettings) { }

    public getPath(node: LoroTreeNode): string {
        const parts: string[] = [];
        let current: LoroTreeNode | undefined = node;
        while (current) {
            // Abort if we reach a deleted node or the Loro internal NONE sentinel
            if (current.isDeleted()) break;
            
            const nodeIdStr = LoroCore.stringifyID(current.id);
            if (nodeIdStr === '[NONE]') break;

            const metadata = this.core.vaultRegistry.get(nodeIdStr) as any;
            const name = metadata?.filename;
            if (name) parts.unshift(name);
            current = current.parent();
        }
        return parts.join('/');
    }

    public getIDByPath(path: string): string | undefined {
        return this.localPathCache.get(path);
    }

    public updateCache(path: string, nodeId: string) {
        this.localPathCache.set(path, nodeId);
    }

    public deleteCache(path: string) {
        this.localPathCache.delete(path);
    }

    public clearCache() {
        this.localPathCache.clear();
    }

    public getAllNodePaths(): Map<string, string> {
        return new Map(this.localPathCache);
    }

    public syncCache(newCache: Map<string, string>) {
        this.localPathCache = newCache;
    }

    public getNodeById(nodeId: string): LoroTreeNode | undefined {
        return this.core.tree.getNodeByID(nodeId as any);
    }

    public getNodeByPath(path: string): LoroTreeNode | undefined {
        const cachedId = this.localPathCache.get(path);
        if (cachedId) {
            const node = this.getNodeById(cachedId);
            if (node && !node.isDeleted()) return node;
        }

        // Cache miss or stale - search manually
        const node = this.findNodeByPath(path);
        if (node) {
            this.updateCache(path, LoroCore.stringifyID(node.id));
        }
        return node;
    }

    public findNodeByPath(path: string): LoroTreeNode | undefined {
        if (!this.core.tree) return undefined;
        const parts = path.split('/');

        const search = (nodes: LoroTreeNode[], depth: number): LoroTreeNode | undefined => {
            const targetName = parts[depth];
            for (const node of nodes) {
                if (node.isDeleted()) continue;

                const nodeIdStr = LoroCore.stringifyID(node.id);
                const metadata = this.core.vaultRegistry.get(nodeIdStr) as any;
                const fileName = metadata?.filename;

                if (fileName === targetName) {
                    if (depth === parts.length - 1) return node;

                    const children = (node as any).children ? (node.children() || []) : [];
                    const found = search(children, depth + 1);
                    if (found) return found;
                }
            }
            return undefined;
        };

        const roots = (this.core.tree as any).roots() || [];
        return search(roots, 0);
    }
}
