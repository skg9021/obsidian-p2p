import { Platform } from 'obsidian';
import { logger } from '../../utils/logger';

/**
 * LoroIdentityManager: Handles the generation and persistence of the 
 * device-specific Peer ID and Device Name.
 * 
 * DESIGN DECISION:
 * We use localStorage instead of Obsidian's synced settings because the Peer ID 
 * must be unique to the physical device and never synced via iCloud/Dropbox.
 */
export class LoroIdentityManager {
    private static readonly PEER_ID_KEY = 'loro-p2p-peer-id';
    private static readonly DEVICE_NAME_KEY = 'loro-p2p-device-name';
    private static vaultId: string = '';

    /**
     * Initializes the manager with a vault-specific ID.
     * This ensures that different vaults on the same device have distinct Peer IDs.
     */
    public static setVaultId(id: string): void {
        this.vaultId = id;
    }

    public static getVaultId(): string {
        return this.vaultId;
    }

    private static getKey(baseKey: string): string {
        return this.vaultId ? `${baseKey}-${this.vaultId}` : baseKey;
    }

    /**
     * Retrieves the persisted Peer ID or generates a new one.
     * Returns a string representation of a u64.
     */
    public static getOrCreatePeerId(): string {
        const key = this.getKey(this.PEER_ID_KEY);
        let peerId = localStorage.getItem(key);
        if (!peerId) {
            // Generate a random u64 as string
            // Loro peer IDs are u64. We use random values to avoid collisions.
            // Note: 2^64 - 1 is the max.
            peerId = this.generateRandomU64();
            localStorage.setItem(key, peerId);
            logger.info(`[Identity] Generated new stable Peer ID: ${peerId} (Vault: ${this.vaultId || 'unknown'})`);
        }
        return peerId;
    }

    /**
     * Retrieves the persisted Device Name or generates a new one.
     * Format: randomID-hostname
     */
    public static getOrCreateDeviceName(settingsDeviceName?: string): string {
        const key = this.getKey(this.DEVICE_NAME_KEY);
        let name = localStorage.getItem(key);

        // If settings have a name and it's different from localStorage, sync them
        if (settingsDeviceName && settingsDeviceName.trim() !== '' && settingsDeviceName !== name) {
            logger.info(`[Identity] Syncing Device Name from settings: ${settingsDeviceName}`);
            localStorage.setItem(key, settingsDeviceName);
            name = settingsDeviceName;
        }

        if (!name) {
            const hostname = this.getCleanHostname();
            const shortId = Math.floor(Math.random() * 10000).toString().padStart(4, '0');
            name = `${shortId}-${hostname}`;
            localStorage.setItem(key, name);
            logger.info(`[Identity] Generated new stable Device Name: ${name} (Vault: ${this.vaultId || 'unknown'})`);
        }
        
        return name;
    }

    /**
     * Updates the persisted Device Name.
     */
    public static setDeviceName(newName: string): void {
        const key = this.getKey(this.DEVICE_NAME_KEY);
        localStorage.setItem(key, newName);
    }

    /**
     * Sanitizes the system hostname for use in the P2P network.
     */
    private static getCleanHostname(): string {
        let hostname = 'unknown-device';

        try {
            if (Platform.isDesktop) {
                // On desktop, try to use the actual OS hostname
                const os = require('os');
                hostname = os.hostname();
            } else if (Platform.isMobile) {
                hostname = 'mobile';
            }
        } catch (e) {
            logger.warn('[Identity] Failed to detect hostname, using fallback');
        }

        // Clean hostname: alphanumeric and hyphens only, lowercase
        return hostname
            .toLowerCase()
            .replace(/[^a-z0-9]/g, '-')
            .replace(/-+/g, '-')
            .replace(/^-|-$/g, '') || 'device';
    }

    private static generateRandomU64(): string {
        // Generate two 32-bit random numbers and combine them
        const high = Math.floor(Math.random() * 0xFFFFFFFF);
        const low = Math.floor(Math.random() * 0xFFFFFFFF);
        
        // Combine into a string (BigInt support is standard in modern environments)
        const id = (BigInt(high) << 32n) | BigInt(low);
        return id.toString();
    }

    /**
     * Resets the identity. USE WITH CAUTION as this will change the peer's identity in the CRDT graph.
     */
    public static resetIdentity() {
        localStorage.removeItem(this.PEER_ID_KEY);
        localStorage.removeItem(this.DEVICE_NAME_KEY);
    }
}
