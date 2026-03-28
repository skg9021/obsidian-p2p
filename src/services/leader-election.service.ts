import { YjsService } from './yjs.service';
import { logger } from './logger.service';

export type LeaderListener = (isLeader: boolean) => void;

export class LeaderElectionService {
    private isLeader = false;
    private listeners: Set<LeaderListener> = new Set();

    constructor(private yjsService: YjsService) {
        this.yjsService.awareness.on('change', () => this.evaluateLeadership());
        // Initial evaluation on startup
        setTimeout(() => this.evaluateLeadership(), 1000);
    }

    public getIsLeader(): boolean {
        return this.isLeader;
    }

    public onLeaderChange(listener: LeaderListener) {
        this.listeners.add(listener);
    }

    public offLeaderChange(listener: LeaderListener) {
        this.listeners.delete(listener);
    }

    private evaluateLeadership() {
        // getStates() returns a Map<clientID, state>
        const states = Array.from(this.yjsService.awareness.getStates().keys());

        if (states.length === 0) {
            // If no states exist we default to not being a leader. 
            // In a fully loaded Yjs environment, we should at least see our own clientID.
            this.updateLeadership(false);
            return;
        }

        // Lowest ID consensus
        const leaderId = Math.min(...states);
        const amILeader = leaderId === this.yjsService.awareness.clientID;

        this.updateLeadership(amILeader);
    }

    private updateLeadership(amILeader: boolean) {
        if (this.isLeader !== amILeader) {
            this.isLeader = amILeader;
            logger.info(`[LeaderElection] I am ${amILeader ? 'now' : 'no longer'} the Leader.`);
            this.notifyListeners();
        }
    }

    private notifyListeners() {
        for (const listener of this.listeners) {
            try {
                listener(this.isLeader);
            } catch (e) {
                logger.error('[LeaderElection] Error in listener', e);
            }
        }
    }

    public destroy() {
        this.listeners.clear();
    }
}
