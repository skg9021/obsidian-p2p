import { Events } from 'obsidian';
import { LoroCore } from './loro-core';
import { INoteBlobService, ITreeIndexService } from '../interfaces';
import { NoteReconciliationRequest } from './note-reconciliation-types';
import { logger } from '../logger.service';
import { DEV_CONFIG } from '../../dev-config';
import { LoroTreeNode } from 'loro-crdt';

/**
 * NoteReconciler: Manages the two-phase pipeline for content-level CRDT merging
 * of Markdown files after a top-level document sync.
 */
export class NoteReconciler {
    /** Maximum time (ms) to wait for n-sync-res before falling through. */
    private readonly RECONCILIATION_TIMEOUT = DEV_CONFIG.noteReconciliation.timeoutMs;

    /** Map of nodeId → NoteReconciliationRequest for pending merges. */
    private pendingRequests: Map<string, NoteReconciliationRequest> = new Map();

    /** True if Phase 1 has detected divergent notes and fired n-sync-req. */
    private reconciliationActive: boolean = false;

    constructor(
        private core: LoroCore,
        private index: ITreeIndexService,
        private noteBlob: INoteBlobService,
        private events: Events
    ) { }

    /**
     * PHASE 1: Scan & Request
     * Walks the tree to find .md files that have divergent local/remote state.
     */
    public async scanAndRequestMerges(): Promise<boolean> {
        if (this.reconciliationActive) return false;

        const roots = (this.core.tree as any).roots() || [];
        const divergentNotes: NoteReconciliationRequest[] = [];

        const walk = async (nodes: LoroTreeNode[]) => {
            for (const node of nodes) {
                if (node.isDeleted()) continue;

                const nodeId = LoroCore.stringifyID(node.id);
                const meta = this.core.vaultRegistry.get(nodeId) as any;

                if (meta && meta.type === 'file' && meta.filename?.endsWith('.md') && meta.hash) {
                    try {
                        // Load local note doc to compare hashes
                        const localDoc = await this.noteBlob.getDoc(nodeId);
                        const localSnapshot = localDoc.export({ mode: 'snapshot' });
                        const localHash = await this.noteBlob.computeHash(localSnapshot);

                        if (localHash !== meta.hash) {
                            divergentNotes.push({
                                nodeId,
                                path: this.index.getPath(node),
                                localHash,
                                remoteHash: meta.hash,
                                requestedAt: Date.now(),
                                resolved: false,
                            });
                        }
                    } catch (e) {
                        logger.error(`[NoteReconciler] Failed to check divergence for ${nodeId}`, e);
                    }
                }

                const children = (node as any).children() || [];
                if (children.length > 0) {
                    await walk(children);
                }
            }
        };

        await walk(roots);

        if (this.core.doc.frontiers().length > 0) {
            logger.debug(`[NoteReconciler] Tree state after scan:\n${this.core.dumpTree()}`);
        }

        if (divergentNotes.length === 0) return false;

        this.reconciliationActive = true;
        for (const req of divergentNotes) {
            this.pendingRequests.set(req.nodeId, req);
            const localVV = await this.noteBlob.getVV(req.nodeId);
            // Trigger event for SyncOrchestrator to broadcast n-sync-req
            this.events.trigger('note:reconcile-request', req.nodeId, localVV);
        }

        const paths = divergentNotes.map(n => `"${n.path}"`).join(', ');
        logger.info(`[NoteReconciler] Phase 1: ${divergentNotes.length} divergent notes detected. Requesting merges for: ${paths}`);
        return true;
    }

    /**
     * PHASE 1b: Handle Response
     * Performs the actual CRDT merge when an n-sync-res arrives.
     */
    public async handleMergeResponse(nodeId: string, remoteDelta: Uint8Array): Promise<void> {
        const request = this.pendingRequests.get(nodeId);
        if (!request || request.resolved) return;

        try {
            const doc = await this.noteBlob.getDoc(nodeId);
            
            // CRDT Merge
            doc.import(remoteDelta);
            doc.commit();

            const mergedSnapshot = doc.export({ mode: 'snapshot' });
            const mergedHash = await this.noteBlob.computeHash(mergedSnapshot);

            // Update registry with merged result
            const meta = this.core.vaultRegistry.get(nodeId) as any;
            this.core.vaultRegistry.set(nodeId, { ...meta, hash: mergedHash });
            this.core.doc.commit();

            // Persist
            await this.noteBlob.storeExternalSnapshot(mergedHash, mergedSnapshot);

            request.resolved = true;
            logger.info(`[NoteReconciler] Merged note "${request.path}" (hash: ${mergedHash.substring(0, 8)})`);
        } catch (e) {
            logger.error(`[NoteReconciler] Failed to handle merge response for ${nodeId}`, e);
        }
    }

    /**
     * PHASE 2 Gate: Determines if the system is ready to apply tree changes to disk.
     */
    public isReadyForDiskSync(): boolean {
        if (!this.reconciliationActive) return true;

        const now = Date.now();
        let allResolved = true;

        for (const [nodeId, req] of this.pendingRequests) {
            if (req.resolved) continue;

            if (now - req.requestedAt > this.RECONCILIATION_TIMEOUT) {
                logger.warn(`[NoteReconciler] Timeout for note "${req.path}" (${nodeId}). Falling through.`);
                req.resolved = true; // Mark as "soft resolved" to unblock
                continue;
            }

            allResolved = false;
        }

        return allResolved;
    }

    /**
     * Clears pending requests and resets state.
     */
    public clear() {
        this.pendingRequests.clear();
        this.reconciliationActive = false;
    }
}
