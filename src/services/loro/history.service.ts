import { LoroCore } from './loro-core';
import { PresenceService } from './presence.service';
import { logger } from '../logger.service';

/**
 * HistoryService: Manages CRDT history traversal, diffing, and time travel.
 */
export class HistoryService {
    constructor(private core: LoroCore, private presence: PresenceService) {}

    getHistory(): any[] {
        if (!this.core.doc) return [];
        const history: any[] = [];
        try {
            this.core.doc.travelChangeAncestors(this.core.doc.frontiers(), (change) => {
                const peerName = this.presence.getPeerName(change.peer);

                history.push({
                    peerId: change.peer,
                    peerName: peerName,
                    timestamp: (change.timestamp || Date.now() / 1000) * 1000, 
                    lamport: change.lamport,
                    message: change.message || 'Synchronized vault updates',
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

    getDiff(fromFrontiers: any[], toFrontiers: any[]) {
        try {
            return this.core.doc.diff(fromFrontiers, toFrontiers, true);
        } catch (e) {
            logger.error('Failed to compute diff', e);
            return [];
        }
    }

    get isDetached(): boolean {
        // @ts-ignore
        return this.core.doc.isDetached ? this.core.doc.isDetached() : false;
    }

    async checkout(frontiers: any[]) {
        if (!frontiers || frontiers.length === 0) return;
        this.core.doc.checkout(frontiers);
    }

    async checkoutToLatest() {
        this.core.doc.checkoutToLatest();
    }
}
