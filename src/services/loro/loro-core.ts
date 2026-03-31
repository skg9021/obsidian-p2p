import { LoroDoc, LoroTree, EphemeralStore, LoroMap } from 'loro-crdt';
import { logger } from '../logger.service';

/**
 * LoroCore: Manages the lifecycle of the primary Loro document and its
 * internal root containers (Tree, Map, Ephemeral).
 */
export class LoroCore {
    public doc!: LoroDoc;
    public tree!: LoroTree;
    public peerMetadataMap!: LoroMap;
    public ephemeral!: EphemeralStore;

    private LoroDocClass: any;
    private EphemeralStoreClass: any;

    async initialize(loro: any) {
        this.LoroDocClass = loro.LoroDoc;
        this.EphemeralStoreClass = loro.EphemeralStore;

        this.doc = new this.LoroDocClass();
        this.tree = this.doc.getTree('obsidian-vault');
        this.peerMetadataMap = this.doc.getMap('peer-metadata');
        this.ephemeral = new this.EphemeralStoreClass(30000); // 30s TTL
        
        logger.info('[LoroCore] Initialized Document, Tree and Ephemeral Store');
    }

    exportUpdate(): Uint8Array {
        return this.doc.export({ mode: 'update' });
    }

    importUpdate(update: Uint8Array) {
        this.doc.import(update);
    }

    exportSnapshot(): Uint8Array {
        return this.doc.export({ mode: 'snapshot' });
    }

    get peerIdStr(): string {
        return this.doc.peerIdStr;
    }

    destroy() {
        this.ephemeral.destroy();
    }
}
