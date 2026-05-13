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
}
