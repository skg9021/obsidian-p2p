import { logger } from '../logger.service';
import { ProviderManager } from '../provider-manager.service';

/**
 * AssetProber: Coordinates the Gossip Discovery protocol (F-PROBE).
 * Replaces the persistent CRDT 'owners' array with ephemeral WebRTC probing.
 */
export class AssetProber {
    // Hash -> Set of PeerIDs that responded to a probe (non-persistent)
    private discoveredProviders: Map<string, Set<string>> = new Map();
    private lastProbeAt: Map<string, number> = new Map();

    constructor(private providerManager: ProviderManager) {}

    public broadcastProbe(hash: string) {
        const now = Date.now();
        const last = this.lastProbeAt.get(hash) || 0;
        
        // Anti-storm: Throttle probes to once every 2 seconds per hash
        if (now - last < 2000) return;
        
        this.lastProbeAt.set(hash, now);
        logger.debug(`[AssetProber] Broadcasting Probe for ${hash.substring(0,8)}`);
        this.providerManager.getStrategies().forEach(s => {
            if (s.provider) {
                s.provider.broadcastProbe(hash);
            }
        });
    }

    public recordProvider(hash: string, peerId: string) {
        let providers = this.discoveredProviders.get(hash);
        if (!providers) {
            providers = new Set();
            this.discoveredProviders.set(hash, providers);
        }
        providers.add(peerId);
        logger.debug(`[AssetProber] Discovery: Peer ${peerId} has hash ${hash.substring(0,8)}`);
    }

    public getProviders(hash: string): string[] {
        const providers = this.discoveredProviders.get(hash);
        return providers ? Array.from(providers) : [];
    }

    public clearProviders(hash: string) {
        this.discoveredProviders.delete(hash);
    }
}
