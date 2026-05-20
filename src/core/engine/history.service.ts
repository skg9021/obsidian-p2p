import { LoroCore } from './loro-core';
import { PresenceService } from './presence.service';
import { logger } from '../../utils/logger';
import { HistoryCollator, CollatedSession } from './history-collator';

/**
 * HistoryService: Manages CRDT history traversal, diffing, and time travel.
 */
export class HistoryService {
    constructor(private core: LoroCore, private presence: PresenceService) {}

    /**
     * Extracts the full edit history from a Loro document.
     * 
     * @param doc Optional document to traverse. Defaults to the main vault doc.
     * @returns Array of history items with peer metadata.
     */
    getHistory(doc: any = this.core.doc): any[] {
        if (!doc) return [];
        const history: any[] = [];
        try {
            doc.travelChangeAncestors(doc.frontiers(), (change: any) => {
                const peerId = change.peer.toString();
                const peerName = this.presence.getPeerName(peerId);
                logger.debug(`[HistoryService] Resolved peer ${peerId} to "${peerName}"`);
                
                // Loro timestamps are in seconds. Fallback to a very old date if missing 
                // to avoid everything looking like "just now".
                const timestamp = change.timestamp ? Number(change.timestamp) * 1000 : 0;

                history.push({
                    peerId: peerId,
                    peerName: peerName,
                    timestamp: timestamp || Date.now(), 
                    lamport: change.lamport,
                    message: change.message || (doc === this.core.doc ? 'Synchronized vault updates' : 'Edited note content'),
                    frontiers: [{ peer: change.peer, counter: change.counter }],
                    deps: change.deps 
                });
                return true; 
            });
        } catch (e) {
            logger.error('Failed to traverse history', e);
        }
        return history.sort((a,b) => b.timestamp - a.timestamp);
    }

    /**
     * Returns the edit history grouped into sessions.
     */
    getCollatedHistory(doc: any = this.core.doc): CollatedSession[] {
        const rawHistory = this.getHistory(doc);
        return HistoryCollator.collate(rawHistory);
    }

    /**
     * Computes a semantic diff between two frontiers.
     */
    getDiff(fromFrontiers: any[], toFrontiers: any[], doc: any = this.core.doc) {
        if (!doc) return [];
        try {
            return doc.diff(fromFrontiers, toFrontiers, true);
        } catch (e) {
            logger.error('Failed to compute diff', e);
            return [];
        }
    }

    /**
     * Indicates if the document view is currently "Time Traveled".
     */
    getIsDetached(doc: any = this.core.doc): boolean {
        if (!doc) return false;
        // @ts-ignore
        return doc.isDetached ? doc.isDetached() : false;
    }

    get isDetached(): boolean {
        return this.getIsDetached(this.core.doc);
    }

    async checkout(frontiers: any[], doc: any = this.core.doc) {
        if (!doc || !frontiers || frontiers.length === 0) return;
        doc.checkout(frontiers);
    }

    async checkoutToLatest(doc: any = this.core.doc) {
        if (!doc) return;
        doc.checkoutToLatest();
    }

    /**
     * Retrieves the text content of a specific note at a given point in time.
     * 
     * @param nodeId The Loro tree node ID string.
     * @param frontiers The frontiers (version vector) to checkout.
     * @param doc The document to use.
     * @returns The text content at that point in time.
     */
    getContentAt(nodeId: string, frontiers: any[], doc: any = this.core.doc): string {
        if (!doc || !frontiers || frontiers.length === 0) {
            logger.warn(`[HistoryService] Cannot get content: missing doc or frontiers. frontiers length: ${frontiers?.length}`);
            return '';
        }
        
        try {
            // We use a temporary fork to avoid affecting the main doc's current view
            const fork = doc.fork();
            fork.checkout(frontiers);
            
            // In our system, notes are LoroText containers.
            // If doc is a note document, the container name is usually 'text'.
            // If doc is the root document (registry), we'd look for nodeId.
            
            // Try explicit nodeId first (root registry style)
            let text = fork.getText(nodeId);
            let content = text.toString();
            
            // Fallback to 'text' if nodeId returned nothing and it wasn't already 'text'
            // We check length 0 because loro.getText() ALWAYS returns a container (empty if new)
            if (content.length === 0 && nodeId !== 'text') {
                const altText = fork.getText('text');
                const altContent = altText.toString();
                if (altContent.length > 0) {
                    logger.debug(`[HistoryService] Fallback to 'text' container for ${nodeId} yielded ${altContent.length} chars`);
                    content = altContent;
                }
            }
            
            logger.debug(`[HistoryService] Retrieved content for ${nodeId} at version ${JSON.stringify(frontiers)}. Length: ${content.length}`);
            return content;
        } catch (e) {
            logger.error(`[HistoryService] Failed to get content at frontiers for ${nodeId}`, e);
            return '';
        }
    }
}
