import { LoroDoc, LoroTree, EphemeralStore, LoroMap } from 'loro-crdt';
import { logger } from '../logger.service';

/**
 * LoroCore: Manages the lifecycle of the primary Loro document and its
 * internal root containers (Tree, Map, Ephemeral).
 */
export class LoroCore {
    public doc!: LoroDoc;
    public tree!: LoroTree;
    public vaultRegistry!: LoroMap;
    public assetRegistry!: LoroMap;
    public presenceMap!: LoroMap;
    public ephemeral!: EphemeralStore;

    private LoroDocClass: any;
    private EphemeralStoreClass: any;

    async initialize(loro: any) {
        this.LoroDocClass = loro.LoroDoc;
        this.EphemeralStoreClass = loro.EphemeralStore;

        this.doc = new this.LoroDocClass();
        this.tree = this.doc.getTree('vault_structure');
        this.vaultRegistry = this.doc.getMap('vault_registry');
        this.assetRegistry = this.doc.getMap('asset-registry');
        this.presenceMap = this.doc.getMap('peer-metadata');
        this.ephemeral = new this.EphemeralStoreClass(30000); // 30s TTL
        
        logger.info('[LoroCore] Initialized Document (vault_structure, vault_registry, peer-metadata)');
    }

    exportUpdate(): Uint8Array {
        return this.doc.export({ mode: 'update' });
    }

    async importUpdate(update: Uint8Array) {
        this.doc.import(update);
    }

    exportSnapshot(): Uint8Array {
        return this.doc.export({ mode: 'snapshot' });
    }

    importSnapshot(data: Uint8Array) {
        try {
            this.doc.import(data);
            // Re-bind container handles after import as they may have been replaced
            this.tree = this.doc.getTree('vault_structure');
            this.vaultRegistry = this.doc.getMap('vault_registry');
            this.assetRegistry = this.doc.getMap('asset-registry');
            this.presenceMap = this.doc.getMap('peer-metadata');
            logger.info(`[LoroCore] Imported snapshot (${data.byteLength} bytes)`);
        } catch (err) {
            logger.error('[LoroCore] Failed to import snapshot', err);
            throw err;
        }
    }

    get peerIdStr(): string {
        return this.doc?.peerIdStr || '';
    }

    /**
     * Deterministically stringify a Loro ID to prevent peer-OS serialization mismatches.
     * Format: 'peerID:counter'
     */
    public static stringifyID(id: any): string {
        if (!id) return '';
        if (typeof id === 'string') return id;
        const peer = id.peer ? id.peer.toString() : '0';
        const counter = id.counter !== undefined ? id.counter : 0;
        return `${peer}:${counter}`;
    }

    destroy() {
        if (this.ephemeral) this.ephemeral.destroy();
    }

    reset() {
        this.doc = new this.LoroDocClass();
        this.tree = this.doc.getTree('vault_structure');
        this.vaultRegistry = this.doc.getMap('vault_registry');
        this.assetRegistry = this.doc.getMap('asset-registry');
        this.presenceMap = this.doc.getMap('peer-metadata');
        this.ephemeral = new this.EphemeralStoreClass(30000); // 30s TTL
        logger.warn('[LoroCore] Factory Reset - CRDT document replaced');
    }
}
