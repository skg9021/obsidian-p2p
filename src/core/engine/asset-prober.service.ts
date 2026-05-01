import { logger } from '../../utils/logger';
import { ProviderManager } from './provider-manager.service';

/**
 * AssetProber: Coordinates the Gossip Discovery protocol (F-PROBE).
 * Replaces the persistent CRDT 'owners' array with ephemeral WebRTC probing.
 */
export class AssetProber {
    // Hash -> Set of PeerIDs that responded to a probe (non-persistent)
    private discoveredProviders: Map<string, Set<string>> = new Map();
    private lastProbeAt: Map<string, number> = new Map();

    /**
     * Creates an instance of the AssetProber.
     * 
     * @param providerManager The network provider manager used for broadcasting probes.
     */
    constructor(private providerManager: ProviderManager) {}

    /**
     * Broadcasts a discovery probe for a specific content hash across all active network strategies.
     * This is a gossip-based operation to find which peers have the required bytes.
     * Throttled to once every 2 seconds per hash to prevent network congestion.
     * 
     * @param hash SHA-256 hash of the content to discover.
     */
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

    /**
     * Records that a specific peer has responded saying they possess the content for a hash.
     * This populates the ephemeral provider map.
     * 
     * @param hash The content hash discovered.
     * @param peerId The ID of the peer that has the content.
     */
    public recordProvider(hash: string, peerId: string) {
        let providers = this.discoveredProviders.get(hash);
        if (!providers) {
            providers = new Set();
            this.discoveredProviders.set(hash, providers);
        }
        providers.add(peerId);
        logger.debug(`[AssetProber] Discovery: Peer ${peerId} has hash ${hash.substring(0,8)}`);
    }

    /**
     * Gets the list of peers known to have the content for a hash.
     * 
     * @param hash The content hash to check.
     * @returns Array of PeerIDs.
     */
    public getProviders(hash: string): string[] {
        const providers = this.discoveredProviders.get(hash);
        return providers ? Array.from(providers) : [];
    }

    /**
     * Clears the discovered providers for a specific hash.
     * Typically called after a successful download or when a search needs to be restarted.
     * 
     * @param hash The content hash to clear.
     */
    public clearProviders(hash: string) {
        this.discoveredProviders.delete(hash);
    }
}
