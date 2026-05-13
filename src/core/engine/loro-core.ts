import { LoroDoc, LoroTree, EphemeralStore, LoroMap } from 'loro-crdt';
import { logger } from '../../utils/logger';
import { ILoroCore, INodeMetadata } from '../interfaces';


/**
 * LoroCore: Manages the lifecycle of the primary Loro document and its
 * internal root containers (Tree, Map, Ephemeral).
 */
export class LoroCore implements ILoroCore {
    public doc!: LoroDoc;
    public tree!: LoroTree;
    public vaultRegistry!: LoroMap;
    public presenceMap!: LoroMap;
    public ephemeral!: EphemeralStore;

    private LoroDocClass: any;
    private EphemeralStoreClass: any;

    private static readonly TREE_ID_NONE_PEER = '18446744073709551615';
    private static readonly TREE_ID_NONE_COUNTER = 2147483647;

    /**
     * Bootstraps the Loro CRDT document and its root containers.
     * Expects the global loro-crdt module for access to LoroDoc and EphemeralStore classes.
     * 
     * @param loro The loaded loro-crdt library.
     * @param peerId Optional stable Peer ID (u64 as string).
     */
    async initialize(loro: any, peerId?: string) {
        this.LoroDocClass = loro.LoroDoc;
        this.EphemeralStoreClass = loro.EphemeralStore;

        this.doc = new this.LoroDocClass();
        this.doc.setRecordTimestamp(true);
        
        if (peerId) {
            try {
                this.doc.setPeerId(BigInt(peerId));
                logger.info(`[LoroCore] Document Peer ID set to stable value: ${peerId}`);
            } catch (e) {
                logger.error(`[LoroCore] Failed to set Peer ID: ${e.message}`);
            }
        }

        this.tree = this.doc.getTree('vault_structure');
        this.vaultRegistry = this.doc.getMap('vault_registry');
        this.presenceMap = this.doc.getMap('peer-metadata');
        this.ephemeral = new this.EphemeralStoreClass(60000); // 60s TTL

        logger.info('[LoroCore] Initialized Document (vault_structure, vault_registry, peer-metadata)');
    }

    /**
     * Exports the current document state as a binary delta update.
     * Useful for real-time broadcasting of local changes to peers.
     * 
     * @returns Binary encoded update data.
     */
    exportUpdate(): Uint8Array {
        return this.doc.export({ mode: 'update' });
    }

    /**
     * Imports a delta update from a remote peer into the local document.
     * This is the primary entry point for real-time synchronization.
     * 
     * @param update Binary encoded update data.
     */
    async importUpdate(update: Uint8Array) {
        try {
            this.doc.import(update);
            // Re-bind container handles to ensure they reference current state
            this.tree = this.doc.getTree('vault_structure');
            this.vaultRegistry = this.doc.getMap('vault_registry');
            this.presenceMap = this.doc.getMap('peer-metadata');
        } catch (err) {
            logger.error('[LoroCore] Failed to import update', err);
            throw err;
        }
    }

    /**
     * Exports the entire document state as a compact snapshot.
     * Optimized for persistence to disk or initial full state transfers.
     * 
     * @returns Binary encoded snapshot data.
     */
    exportSnapshot(): Uint8Array {
        return this.doc.export({ mode: 'snapshot' });
    }

    /**
     * Imports a full document snapshot, replacing or merging with current state.
     * Automatically re-binds container handles (Tree, Map) to ensure they reference the new state.
     * 
     * @param data Binary encoded snapshot data.
     * @throws Error if the snapshot is corrupted or invalid.
     */
    importSnapshot(data: Uint8Array) {
        try {
            this.doc.import(data);
            // Re-bind container handles after import as they may have been replaced
            this.tree = this.doc.getTree('vault_structure');
            this.vaultRegistry = this.doc.getMap('vault_registry');
            this.presenceMap = this.doc.getMap('peer-metadata');
            logger.info(`[LoroCore] Imported snapshot (${data.byteLength} bytes)`);
        } catch (err) {
            logger.error('[LoroCore] Failed to import snapshot', err);
            throw err;
        }
    }

    /**
     * Returns the globally unique Peer ID string for this instance.
     */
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

        // Use the standard Loro 'counter@peer' format
        const peer = id.peer ? id.peer.toString() : '0';
        const counter = id.counter !== undefined ? id.counter : 0;
        
        if (peer === LoroCore.TREE_ID_NONE_PEER && counter === LoroCore.TREE_ID_NONE_COUNTER) {
            return '[NONE]';
        }
        
        return `${counter}@${peer}`;
    }


    /**
     * Factory Reset: Destroys the current Loro document and initializes a fresh one.
     * Used during "Wipe Sync State" operations.
     */
    reset() {
        this.doc = new this.LoroDocClass();
        this.tree = this.doc.getTree('vault_structure');
        this.vaultRegistry = this.doc.getMap('vault_registry');
        this.presenceMap = this.doc.getMap('peer-metadata');
        this.ephemeral = new this.EphemeralStoreClass(30000); // 30s TTL
        logger.warn('[LoroCore] Factory Reset - CRDT document replaced');
    }

    /**
     * Generates a hierarchical debug string representing the current Loro Tree.
     * Useful for troubleshooting metadata desyncs.
     */
    dumpTree(): string {
        if (!this.tree) return 'Tree not initialized';

        const lines: string[] = ['--- Loro Tree Structure (Incl. Deleted) ---'];
        const processNode = (node: any, depth: number) => {
            if (!node || !node.id) return;
            
            const nodeId = LoroCore.stringifyID(node.id);
            if (nodeId === '[NONE]') return;

            const meta = this.vaultRegistry.get(nodeId) as INodeMetadata | undefined;
            const name = meta?.filename || 'unnamed';
            const type = meta?.type || 'unknown';
            const hash = meta?.hash || '';

            const indent = '  '.repeat(depth);

            const status = node.isDeleted() ? ' [DELETED]' : '';
            let line = `${indent}${type === 'folder' ? '📁' : '📄'} ${name}${status}`;
            if (hash) line += ` [hash: ${hash.substring(0, 16)}]`;
            line += ` (id: ${nodeId})`;

            lines.push(line);

            // Recurse into children
            try {
                const children = node.children ? (node.children() || []) : [];
                for (const child of children) {
                    processNode(child, depth + 1);
                }
            } catch (e) {
                lines.push(`${indent}  ⚠️ [Children unreachable: ${e.message}]`);
            }
        };

        // Get all nodes and filter for those with no parent (the true roots, active or deleted)
        // Also filter out the internal NONE node handle
        const allNodes = (this.tree as any).nodes ? ((this.tree as any).nodes() || []) : [];
        const roots = allNodes.filter((n: any) => {
            if (!n || !n.id) return false;
            const id = LoroCore.stringifyID(n.id);
            return id !== '[NONE]' && n.parent() === undefined;
        });

        for (const root of roots) {
            processNode(root, 0);
        }
        return lines.join('\n');
    }

    /**
     * Returns a list of all non-deleted node IDs currently in the tree.
     * Used for Garbage Collection of orphaned note blobs.
     */
    public getAllNodeIds(): string[] {
        if (!this.tree) return [];
        const allNodes = (this.tree as any).nodes ? ((this.tree as any).nodes() || []) : [];
        return allNodes
            .filter((n: any) => n && n.id && !n.isDeleted() && LoroCore.stringifyID(n.id) !== '[NONE]')
            .map((n: any) => LoroCore.stringifyID(n.id));
    }
    /**
     * Releases WASM resources and cleans up subscriptions.
     */
    public destroy(): void {
        if (this.ephemeral) {
            this.ephemeral.destroy();
        }
        if (this.doc) {
            try {
                this.doc.free();
            } catch (e) {
                // Already freed or not applicable
            }
        }
    }
}
