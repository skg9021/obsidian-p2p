import { LoroService } from './loro.service';
import { logger } from '../../utils/logger';
import { ProviderManager } from './provider-manager.service';
import { Events } from 'obsidian';

export type LeaderListener = (isLeader: boolean) => void;

export class LeaderElectionService {
    private isLeader = false;
    private listeners: Set<LeaderListener> = new Set();
    private checkInterval: any;

    constructor(
        private loroService: LoroService,
        private providerManager: ProviderManager,
        private events: Events
    ) {
        // Evaluate whenever peers update via the events bus
        this.events.on('loro:peers-updated', () => {
            this.evaluateLeadership();
        });
        
        // Periodic check as fallback
        this.checkInterval = setInterval(() => this.evaluateLeadership(), 10000);
        
        // Initial evaluation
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
        if (!this.loroService.doc) return; // Wait until Loro is initialized
        const peers = this.providerManager.getPeers();
        const myId = this.loroService.doc.peerIdStr;
        
        if (peers.length === 0) {
            // Only me
            this.updateLeadership(true);
            return;
        }

        //consensus: lowest peer ID is leader
        //Peer IDs are strings like "12345678"
        const ids = peers.map(p => p.id);
        ids.push(myId);
        
        ids.sort();
        const leaderId = ids[0];
        const amILeader = leaderId === myId;

        this.updateLeadership(amILeader);
    }

    private updateLeadership(amILeader: boolean) {
        if (this.isLeader !== amILeader) {
            this.isLeader = amILeader;
            logger.info(`[LeaderElection] I am ${amILeader ? 'now' : 'no longer'} the Leader. (Loro PeerID: ${this.loroService.doc.peerIdStr})`);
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
        if (this.checkInterval) clearInterval(this.checkInterval);
        this.listeners.clear();
    }
}
