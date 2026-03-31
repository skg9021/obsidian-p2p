import { LoroTreeNode } from 'loro-crdt';
import { LoroCore } from './loro-core';
import { P2PSettings } from '../../settings';

/**
 * TreeIndexService: Handles bidirectional mapping between disk path and Loro Node IDs.
 */
export class TreeIndexService {
    // Non-synced cache for fast path -> nodeId (string) lookup
    private localPathCache: Map<string, string> = new Map();

    constructor(private core: LoroCore, private settings: P2PSettings) {}

    public getPath(node: LoroTreeNode): string {
        const parts: string[] = [];
        let current: LoroTreeNode | undefined = node;
        while (current) {
            const nodeId = LoroCore.stringifyID(current.id);
            const metadata = this.core.vaultRegistry.get(nodeId) as any;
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

    public findNodeByPath(path: string): LoroTreeNode | undefined {
        if (!this.core.tree) return undefined;
        const parts = path.split('/');
        
        const search = (nodes: any[], depth: number): LoroTreeNode | undefined => {
            const targetName = parts[depth];
            for (const node of nodes) {
                if (node.data.get('name') === targetName) {
                    if (depth === parts.length - 1) return node;
                    const children = node.children ? (node.children() || []) : [];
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
