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
            // 1. Group by Path (Normalized) -> Map<name, LoroTreeNode[]>
            const nameGroups = new Map<string, LoroTreeNode[]>();
            
            for (const node of nodes) {
                const metadata = this.core.vaultRegistry.get(node.id.toString()) as any;
                if (!metadata) continue;

                const name = metadata.filename || 'unnamed';
                if (!nameGroups.has(name)) {
                    nameGroups.set(name, []);
                }
                nameGroups.get(name)!.push(node);
            }

            // 2. Resolve collisions in each group
            for (const [originalName, group] of nameGroups.entries()) {
                if (group.length <= 1) {
                    // No collision, just recurse
                    this.recurse(group[0], processLevel);
                    continue;
                }

                // Deterministic Winner Selection:
                // Sort by: 1. lamport (desc), 2. peer_id (desc)
                const sortedGroup = [...group].sort((a, b) => {
                    const metaA = this.core.vaultRegistry.get(a.id.toString()) as any;
                    const metaB = this.core.vaultRegistry.get(b.id.toString()) as any;
                    
                    const lampA = metaA?.lamport || 0;
                    const lampB = metaB?.lamport || 0;
                    
                    if (lampA !== lampB) return lampB - lampA; 
                    
                    const peerA = metaA?.peer_id || '';
                    const peerB = metaB?.peer_id || '';
                    return peerB.localeCompare(peerA);
                });

                const winner = sortedGroup[0];
                const winnerMeta = this.core.vaultRegistry.get(winner.id.toString()) as any;
                const winnerHash = winnerMeta?.hash;

                // Process Losers
                for (let i = 1; i < sortedGroup.length; i++) {
                    const loser = sortedGroup[i];
                    const loserId = loser.id.toString();
                    const loserMeta = this.core.vaultRegistry.get(loserId) as any;
                    
                    if (!loserMeta) continue;

                    // --- Phase 1: Silent Deduplication (Identical Content) ---
                    if (winnerHash && loserMeta.hash === winnerHash) {
                        logger.info(`[ConflictResolver] Silent Merge: ${originalName} (Hash match)`);
                        this.core.tree.delete(loserId as any);
                        this.core.vaultRegistry.delete(loserId);
                        continue;
                    }

                    // --- Phase 2: Conflict Naming (Divergent Content) ---
                    const peerId = loserMeta.peer_id || 'unknown';
                    const peerName = (this.core.presenceMap.get(peerId) as string) || 'Unknown';
                    const conflictSuffix = ` (Conflict - ${peerName}@${peerId.substring(0, 4)})`;

                    const lastDot = originalName.lastIndexOf('.');
                    let nameWithoutExt = originalName;
                    let ext = '';
                    if (lastDot !== -1 && lastDot > 0) {
                        nameWithoutExt = originalName.substring(0, lastDot);
                        ext = originalName.substring(lastDot);
                    }

                    // Check if name already has this exact suffix to avoid loops
                    if (originalName.includes(conflictSuffix)) continue;

                    const newName = `${nameWithoutExt}${conflictSuffix}${ext}`;
                    
                    logger.warn(`[ConflictResolver] Collision: ${originalName} -> ${newName}`);
                    this.core.vaultRegistry.set(loserId, {
                        ...loserMeta,
                        filename: newName
                    });

                    // Recurse into the winner and losers (losers are now uniquely named)
                    this.recurse(loser, processLevel);
                }
                
                this.recurse(winner, processLevel);
            }
        };

        const roots = (this.core.tree as any).roots() || [];
        processLevel(roots);
        this.core.doc.commit({ timestamp: Date.now() / 1000 });
    }

    private recurse(node: LoroTreeNode, cb: (nodes: LoroTreeNode[]) => void) {
        if (!node) return;
        const children = (node as any).children ? ((node as any).children() || []) : [];
        if (children.length > 0) {
            cb(children);
        }
    }
}
