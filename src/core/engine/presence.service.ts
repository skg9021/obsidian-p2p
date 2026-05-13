import { LoroCore } from './loro-core';
import { PeerInfo } from '../interfaces/p2p-types';

/**
 * PresenceService: Manages ephemeral network state and peer-metadata lookup.
 */
export class PresenceService {
    private heartbeatTimer: any = null;

    private localPresence: any = {};

    constructor(private core: LoroCore) {
        // Heartbeat to keep local presence alive in the ephemeral store (60s TTL)
        this.heartbeatTimer = setInterval(() => {
            if (this.localPresence && Object.keys(this.localPresence).length > 0) {
                this.core.ephemeral.set(this.core.peerIdStr, this.localPresence);
            }
        }, 30000); // 30s heartbeat
    }

    updatePresence(data: any) {
        const myId = this.core.peerIdStr;
        this.localPresence = { ...this.localPresence, ...data };
        this.core.ephemeral.set(myId, this.localPresence);

        if (data.name) {
            const currentName = this.core.presenceMap.get(myId);
            if (currentName !== data.name) {
                this.core.presenceMap.set(myId, data.name);
                this.core.doc.commit();
            }
        }
    }

    setLocalNetworkMetadata(ips: string[], isHost: boolean, port?: number) {
        this.updatePresence({
            ip: ips.length > 0 ? ips[0] : undefined,
            isHost: isHost,
            port: port,
        });
    }

    getPeerName(peerId: string | bigint): string {
        const idStr = peerId.toString();
        const name = this.core.presenceMap.get(idStr) as string;
        const shortId = idStr.length > 8 ? idStr.slice(0, 6) + '..' : idStr;
        
        if (name) {
            return `${name} (${shortId})`;
        }
        
        const label = idStr === this.core.peerIdStr ? 'You' : 'Unknown';
        return `${label} (${shortId})`;
    }

    destroy() {
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    }
}
