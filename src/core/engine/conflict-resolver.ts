import { LoroTreeNode } from 'loro-crdt';
import { LoroCore } from './loro-core';
import { DocRepository } from './doc-repository.service';
import { logger } from '../../utils/logger';
import { P2PSettings } from '../../settings';
import { ReconciliationState } from '../reconciler/reconciliation-state';

/**
 * ConflictResolver: Implements deterministic reconciliation for tree name collisions.
 */
export class ConflictResolver {
    constructor(
        private core: LoroCore, 
        private settings: P2PSettings,
        private noteBlob: DocRepository,
        private state: ReconciliationState
    ) {}

    /**
     * Deterministically resolves name collisions in the Loro Tree.
     * Phase 1: Folder Evacuation (Top-Down)
     * Phase 2: File Deduplication (Bottom-Up)
     * 
     * @returns Promise<boolean> - True if any structural mutations occurred.
     */
    public async resolveSemanticConflicts(): Promise<boolean> {
        if (!this.core.tree) return false;
        
        let modified = false;
        logger.debug('[ConflictResolver] Starting high-fidelity reconciliation...');

        const processLevel = async (nodes: LoroTreeNode[]) => {
            // Group by name for collision detection
            const nameGroups = new Map<string, LoroTreeNode[]>();
            
            for (const node of nodes) {
                const nodeIdStr = LoroCore.stringifyID(node.id);
                const metadata = this.core.vaultRegistry.get(nodeIdStr) as any;
                if (!metadata) continue;

                const name = metadata.filename || 'unnamed';
                if (!nameGroups.has(name)) {
                    nameGroups.set(name, []);
                }
                nameGroups.get(name)!.push(node);
            }

            for (const [originalName, group] of nameGroups.entries()) {
                if (group.length <= 1) {
                    if (group[0]) await this.recurse(group[0], processLevel);
                    continue;
                }

                logger.debug(`[ConflictResolver] Collision detected at "${originalName}" (${group.length} nodes)`);

                // Pick deterministic winner: Lowest Lamport, then Alphanumeric PeerID
                const sortedGroup = [...group].sort((a, b) => {
                    const idA = LoroCore.stringifyID(a.id);
                    const idB = LoroCore.stringifyID(b.id);
                    const metaA = this.core.vaultRegistry.get(idA) as any;
                    const metaB = this.core.vaultRegistry.get(idB) as any;
                    const lampA = metaA?.lamport || 0;
                    const lampB = metaB?.lamport || 0;
                    if (lampA !== lampB) return lampA - lampB; 
                    return (metaA?.peer_id || '').localeCompare(metaB?.peer_id || '');
                });

                const winner = sortedGroup[0];
                const winnerId = LoroCore.stringifyID(winner.id);
                const winnerMeta = this.core.vaultRegistry.get(winnerId) as any;
                const isFolder = winnerMeta?.type === 'folder';

                for (let i = 1; i < sortedGroup.length; i++) {
                    const loser = sortedGroup[i];
                    const loserId = LoroCore.stringifyID(loser.id);
                    const loserMeta = this.core.vaultRegistry.get(loserId) as any;
                    if (!loserMeta) continue;


                    // --- PASS 1: FOLDER EVACUATION ---
                    if (isFolder && loserMeta.type === 'folder') {
                        logger.debug(`[ConflictResolver] Folder Evacuation: Merging ${loserId} into ${winnerId}`);
                        const children = (loser as any).children ? ((loser as any).children() || []) : [];
                        for (const child of children) {
                            if (!child.isDeleted() && !winner.isDeleted()) {
                                try {
                                    this.core.tree.move(child.id, winner.id);
                                    modified = true;
                                } catch (e) {
                                    logger.warn(`[ConflictResolver] Failed to move child ${child.id} to ${winnerId}: ${e}`);
                                }
                            }
                        }
                        if (!loser.isDeleted()) {
                            try {
                                this.core.tree.delete(loser.id);
                                this.core.vaultRegistry.delete(loserId);
                                modified = true;
                            } catch (e) {
                                logger.error(`[ConflictResolver] Failed to delete folder ${loserId}: ${e}`);
                            }
                        }
                        continue;
                    }

                    // --- PASS 2: FILE DEDUPLICATION (HASH-BASED) ---
                    if (!isFolder && loserMeta.type === 'file') {
                        let hashesMatch = false;
                        const isMarkdown = (originalName || '').toLowerCase().endsWith('.md');

                        if (isMarkdown) {
                            // Priority 1: Check global hash registry (populated via manifests)
                            const winHash = this.state.getHash(winnerId);
                            const losHash = this.state.getHash(loserId);

                            if (winHash && losHash && winHash === losHash) {
                                hashesMatch = true;
                            } else {
                                // Priority 2: Fallback to local IndexedDB metadata (if already synced)
                                const winLocalMeta = await this.noteBlob.getNoteMeta(winnerId);
                                const losLocalMeta = await this.noteBlob.getNoteMeta(loserId);
                                if (winLocalMeta?.hash && losLocalMeta?.hash && winLocalMeta.hash === losLocalMeta.hash) {
                                    hashesMatch = true;
                                }
                            }
                        } else {
                            // Binary files carry hash in the Root LoroDoc (VaultRegistry)
                            if (winnerMeta.hash && loserMeta.hash && winnerMeta.hash === loserMeta.hash) {
                                hashesMatch = true;
                            }
                        }

                        if (hashesMatch) {
                            logger.info(`[ConflictResolver] Silent Merge: "${originalName}" (Identical Hashes)`);
                            if (!loser.isDeleted()) {
                                try {
                                    this.core.tree.delete(loser.id);
                                    this.core.vaultRegistry.delete(loserId);
                                    modified = true;
                                } catch (e) {
                                    logger.error(`[ConflictResolver] Failed to silent-delete file ${loserId}: ${e}`);
                                }
                            }
                            continue;
                        }

                        // Divergent Content -> Rename
                        const peerId = loserMeta.peer_id || 'unknown';
                        const conflictSuffix = ` (Conflict - ${peerId.substring(0, 8)})`;

                        if (!originalName.includes(conflictSuffix)) {
                            const lastDot = originalName.lastIndexOf('.');
                            const nameNoExt = lastDot > 0 ? originalName.substring(0, lastDot) : originalName;
                            const ext = lastDot > 0 ? originalName.substring(lastDot) : '';
                            const newName = `${nameNoExt}${conflictSuffix}${ext}`;
                            
                            logger.info(`[ConflictResolver] Conflict Rename: ${originalName} -> ${newName}`);
                            this.core.vaultRegistry.set(loserId, { ...loserMeta, filename: newName });
                            modified = true;
                        }
                    }
                    
                    await this.recurse(loser, processLevel);
                }
                
                await this.recurse(winner, processLevel);
            }
        };

        const roots = (this.core.tree as any).roots() || [];
        await processLevel(roots);
        
        if (modified) {
            this.core.doc.commit({ timestamp: Date.now() / 1000 });
            logger.info('[ConflictResolver] Semantic reconciliation complete (mutations applied).');
        } else {
            logger.debug('[ConflictResolver] Semantic reconciliation complete (no changes).');
        }

        return modified;
    }

    private async recurse(node: LoroTreeNode, cb: (nodes: LoroTreeNode[]) => Promise<void>) {
        if (!node || node.isDeleted()) return;
        const children = (node as any).children ? ((node as any).children() || []) : [];
        if (children.length > 0) {
            await cb(children);
        }
    }
}
