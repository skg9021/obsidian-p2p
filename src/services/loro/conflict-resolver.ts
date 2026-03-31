import { LoroTreeNode } from 'loro-crdt';
import { LoroCore } from './loro-core';
import { logger } from '../logger.service';

/**
 * ConflictResolver: Implements deterministic reconciliation for tree name collisions.
 */
export class ConflictResolver {
    constructor(private core: LoroCore) {}

    /**
     * Deterministically resolves name collisions in the Loro Tree.
     * 1. Silent Deduplication: Merges nodes with the same name AND same hash.
     * 2. Friendly Renaming: Renames nodes with different hashes using device names.
     */
    public async resolveSemanticConflicts() {
        if (!this.core.tree) return;
        
        const processLevel = (nodes: LoroTreeNode[]) => {
            const hashToWinner = new Map<string, LoroTreeNode>();
            
            // Sort nodes by TreeID for deterministic winner selection
            const sortedNodes = [...nodes].sort((a, b) => a.id.toString().localeCompare(b.id.toString()));
            const survivors: LoroTreeNode[] = [];

            // --- Phase 1: Silent Deduplication ---
            for (const node of sortedNodes) {
                const hash = node.data.get('hash') as string;
                if (hash) {
                    if (hashToWinner.has(hash)) {
                        logger.info(`[ConflictResolver] Healing sync: Merging identical files via hash ${hash.substring(0, 8)}`);
                        this.core.tree.delete(node.id.toString() as any);
                        continue; 
                    } else {
                        hashToWinner.set(hash, node);
                    }
                }
                survivors.push(node);
            }

            // --- Phase 2: Name Collision Grouping ---
            const nameGroups = new Map<string, LoroTreeNode[]>();
            for (const node of survivors) {
                const name = node.data.get('name') as string || 'unnamed';
                if (!nameGroups.has(name)) nameGroups.set(name, []);
                nameGroups.get(name)!.push(node);
            }

            for (const [name, group] of nameGroups.entries()) {
                const allHashesReady = group.every(n => n.data.get('hash') !== undefined);
                if (!allHashesReady) continue; 

                if (group.length > 1) {
                    for (let i = 1; i < group.length; i++) {
                        const node = group[i];
                        const nodeIdStr = node.id.toString();
                        const peerId = nodeIdStr.split(/[at:@]/)[0] || 'unknown'; 
                        const peerName = (this.core.peerMetadataMap.get(peerId) as string) || peerId.substring(0, 6);
                        
                        const stripRegex = / \(Conflict - [^)]+\)/g;
                        const baseName = name.replace(stripRegex, '');
                        const lastDot = baseName.lastIndexOf('.');
                        
                        let nameWithoutExt = baseName;
                        let ext = '';
                        if (lastDot !== -1 && lastDot > 0) {
                            nameWithoutExt = baseName.substring(0, lastDot);
                            ext = baseName.substring(lastDot);
                        }
                        
                        const newName = `${nameWithoutExt} (Conflict - ${peerName})${ext}`;
                        if (node.data.get('name') !== newName) {
                            logger.warn(`[ConflictResolver] Semantic conflict resolved: ${name} -> ${newName}`);
                            node.data.set('name', newName);
                        }
                    }
                }
                
                // Recurse
                for (const node of survivors) {
                    const children = (node as any).children ? ((node as any).children() || []) : [];
                    if (children.length > 0) processLevel(children);
                }
            }
        };

        const roots = (this.core.tree as any).roots() || [];
        processLevel(roots);
        this.core.doc.commit({ timestamp: Date.now() / 1000 });
    }
}
