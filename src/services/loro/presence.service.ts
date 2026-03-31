import { LoroCore } from './loro-core';
import { PeerInfo } from '../p2p-types';

/**
 * PresenceService: Manages ephemeral network state and peer-metadata lookup.
 */
export class PresenceService {
    constructor(private core: LoroCore) {}

    updatePresence(data: any) {
        const myId = this.core.peerIdStr;
        const current = (this.core.ephemeral.get(myId) || {}) as Record<string, any>;
        const updated = { ...current, ...data };
        this.core.ephemeral.set(myId, updated);

        if (data.name) {
            this.core.peerMetadataMap.set(myId, data.name);
            this.core.doc.commit();
        }
    }

    setLocalNetworkMetadata(ips: string[], isHost: boolean, port?: number) {
        this.updatePresence({
            ip: ips.length > 0 ? ips[0] : undefined,
            isHost: isHost,
            port: port,
        });
    }

    getPeerName(peerId: string): string {
        const name = this.core.peerMetadataMap.get(peerId) as string;
        if (name) return name;
        return peerId === this.core.peerIdStr ? 'You' : `Unknown (#${peerId.slice(0, 6)})`;
    }
}
