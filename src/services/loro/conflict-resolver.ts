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
     * Phase 1: Folder Evacuation (Top-Down)
     * Phase 2: File Deduplication (Bottom-Up)
     */
    public async resolveSemanticConflicts() {
        if (!this.core.tree) return;
        
        logger.info('[ConflictResolver] Starting high-fidelity reconciliation...');

        const processLevel = async (nodes: LoroTreeNode[]) => {
            // Group by name for collision detection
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

            for (const [originalName, group] of nameGroups.entries()) {
                if (group.length <= 1) {
                    await this.recurse(group[0], processLevel);
                    continue;
                }

                logger.debug(`[ConflictResolver] Collision detected at "${originalName}" (${group.length} nodes)`);

                // Pick deterministic winner: Lowest Lamport, then Alphanumeric PeerID
                const sortedGroup = [...group].sort((a, b) => {
                    const metaA = this.core.vaultRegistry.get(a.id.toString()) as any;
                    const metaB = this.core.vaultRegistry.get(b.id.toString()) as any;
                    const lampA = metaA?.lamport || 0;
                    const lampB = metaB?.lamport || 0;
                    if (lampA !== lampB) return lampA - lampB; 
                    return (metaA?.peer_id || '').localeCompare(metaB?.peer_id || '');
                });

                const winner = sortedGroup[0];
                const winnerId = winner.id.toString();
                const winnerMeta = this.core.vaultRegistry.get(winnerId) as any;
                const isFolder = winnerMeta?.type === 'folder';

                for (let i = 1; i < sortedGroup.length; i++) {
                    const loser = sortedGroup[i];
                    const loserId = loser.id.toString();
                    const loserMeta = this.core.vaultRegistry.get(loserId) as any;
                    if (!loserMeta) continue;

                    // Yield to UI thread to prevent freezing
                    await new Promise(resolve => requestAnimationFrame(resolve));

                    // --- PASS 1: FOLDER EVACUATION ---
                    if (isFolder && loserMeta.type === 'folder') {
                        logger.debug(`[ConflictResolver] Folder Evacuation: Merging ${loserId} into ${winnerId}`);
                        const children = (loser as any).children ? ((loser as any).children() || []) : [];
                        for (const child of children) {
                            if (!child.isDeleted() && !winner.isDeleted()) {
                                try {
                                    this.core.tree.move(child.id, winner.id);
                                } catch (e) {
                                    logger.warn(`[ConflictResolver] Failed to move child ${child.id} to ${winnerId}: ${e}`);
                                }
                            }
                        }
                        if (!loser.isDeleted()) {
                            try {
                                this.core.tree.delete(loser.id);
                                this.core.vaultRegistry.delete(loserId);
                            } catch (e) {
                                logger.error(`[ConflictResolver] Failed to delete folder ${loserId}: ${e}`);
                            }
                        }
                        continue;
                    }

                    // --- PASS 2: FILE DEDUPLICATION (HASH) ---
                    if (!isFolder && loserMeta.type === 'file') {
                        if (winnerMeta?.hash && loserMeta.hash === winnerMeta.hash) {
                            logger.info(`[ConflictResolver] Silent Merge: "${originalName}" (Identical Hashes)`);
                            if (!loser.isDeleted()) {
                                try {
                                    this.core.tree.delete(loser.id);
                                    this.core.vaultRegistry.delete(loserId);
                                } catch (e) {
                                    logger.error(`[ConflictResolver] Failed to silent-delete file ${loserId}: ${e}`);
                                }
                            }
                            continue;
                        }

                        // Divergent Content -> Rename
                        const peerId = loserMeta.peer_id || 'unknown';
                        const peerName = (this.core.presenceMap.get(peerId) as any)?.name || 'Unknown';
                        const conflictSuffix = ` (Conflict - ${peerName}@${peerId.substring(0, 4)})`;

                        if (!originalName.includes(conflictSuffix)) {
                            const lastDot = originalName.lastIndexOf('.');
                            const nameNoExt = lastDot > 0 ? originalName.substring(0, lastDot) : originalName;
                            const ext = lastDot > 0 ? originalName.substring(lastDot) : '';
                            const newName = `${nameNoExt}${conflictSuffix}${ext}`;
                            
                            logger.warn(`[ConflictResolver] Conflict Rename: ${originalName} -> ${newName}`);
                            this.core.vaultRegistry.set(loserId, { ...loserMeta, filename: newName });
                        }
                    }
                    
                    await this.recurse(loser, processLevel);
                }
                
                await this.recurse(winner, processLevel);
            }
        };

        const roots = (this.core.tree as any).roots() || [];
        await processLevel(roots);
        this.core.doc.commit({ timestamp: Date.now() / 1000 });
        logger.info('[ConflictResolver] Semantic reconciliation complete.');
    }

    private async recurse(node: LoroTreeNode, cb: (nodes: LoroTreeNode[]) => Promise<void>) {
        if (!node || node.isDeleted()) return;
        const children = (node as any).children ? ((node as any).children() || []) : [];
        if (children.length > 0) {
            await cb(children);
        }
    }
}
