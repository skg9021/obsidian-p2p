import { App, TFile, TAbstractFile, Events, Plugin } from 'obsidian';
import { LoroDoc, LoroTree, LoroMap, EphemeralStore, LoroTreeNode } from 'loro-crdt';
import { PeerInfo, ConnectionStatus } from './p2p-types';
import { P2PSettings } from '../settings';
import { NoteLocalMeta } from './storage/blob-storage';

/**
 * SystemState: Defines the discrete phases of the plugin's lifecycle.
 * Used by the Bootstrapper to manage initialization order and by services to gate network operations.
 */
export enum SystemState {
    /** Phase 0: Synchronous instantiation of service classes with no side effects. */
    BOOTING = 0,
    /** Phase 1: Loading large dependencies (WASM) and opening local databases (idb). */
    HYDRATING = 1,
    /** Phase 2: Auditing the local file system to establish a local source of truth. */
    RECONCILING = 2,
    /** Phase 3: Local data is indexed and stable. The UI can be safely unlocked. */
    RECONCILED = 3,
    /** Phase 4: Network strategies are connected and synchronization is active. */
    READY = 4
}

/**
 * ISystemStateTracker: Interface for the service that tracks and broadcasts system state changes.
 */
export interface ISystemStateTracker {
    /** Gets the current SystemState. */
    getState(): SystemState;
    /** Transitions to a new SystemState and notifies listeners. */
    setState(state: SystemState): void;
    /** Registers a callback for state transitions. */
    onStateChange(cb: (state: SystemState) => void): void;
    /** Returns a promise that resolves when the system reaches SystemState.READY. */
    waitUntilReady(): Promise<boolean>;
}

/**
 * INoteBlobService: Manages content-addressable storage (CAS) for note snapshots and binary blobs.
 * Handles hash computation and delta synchronization for offloaded notes.
 */
export interface INoteBlobService {
    /** Prepares the underlying storage engine (e.g. IndexedDB). */
    initialize(): Promise<void>;
    /** Retrieves or creates a Loro document for a specific node ID from storage. */
    getDoc(nodeId: string, initialSnapshot?: Uint8Array): Promise<LoroDoc>;
    /** Integrates a remote update into a locally stored note blob. */
    importRemoteUpdate(nodeId: string, update: Uint8Array): Promise<void>;
    /** Fetches a binary snapshot by its content hash. */
    getStoredSnapshot(hash: string): Promise<Uint8Array | undefined>;
    /** Computes the SHA-256 hash of a binary buffer. */
    computeHash(data: Uint8Array): Promise<string>;
    /** Manually stores an external binary asset in the CAS. */
    storeExternalSnapshot(hash: string, data: Uint8Array): Promise<void>;
    /** Gets the Version Vector (VV) for a locally stored note to assist in delta sync. */
    getVV(nodeId: string): Promise<Uint8Array>;
    /** Sets the primary Loro PeerId to ensure consistent authorship. */
    setMainPeerId(peerId: string): void;
    /** Persists all dirty blobs to disk. */
    flushAll(): Promise<void>;
    /** Releases storage resources. */
    destroy(): void;

    /** Retrieves the local metadata for a note from IndexedDB. */
    getNoteMeta(nodeId: string): Promise<NoteLocalMeta | undefined>;
    /** Builds a compact manifest of all known notes for the handshake protocol. */
    buildManifest(): Promise<Map<string, NoteLocalMeta>>;
    /** Removes local metadata for a deleted note. */
    deleteNoteMeta(nodeId: string): Promise<void>;
    /** Replaces a note's doc entirely with a snapshot (Adopt Frontiers). */
    replaceDoc(nodeId: string, snapshot: Uint8Array): Promise<void>;
}

export interface IProviderManager {
    setupLoro(doc: LoroDoc, ephemeral: EphemeralStore): void;
    getStrategies(): any[];
    getStrategy(id: string): any;
    broadcast(data: Uint8Array): void;
    broadcastNoteUpdate(nodeId: string, update: Uint8Array): void;
    onPeersUpdated(cb: (peers: PeerInfo[]) => void): void;
    getPeers(): PeerInfo[];
    getPeerProvider(loroId: string): any;
    connectAll(roomName: string, settings: any): Promise<void>;
    disconnectAll(): void;
    destroy(): void;
    broadcastNoteManifest(manifest: Map<string, { hash: string, frontiers: Uint8Array }>): void;
}

export interface ILoroCore {
    initialize(loro: any): Promise<void>;
    doc: LoroDoc;
    tree: LoroTree;
    vaultRegistry: LoroMap;
    assetRegistry: LoroMap;
    presenceMap: LoroMap;
    ephemeral: EphemeralStore;
    peerIdStr: string;
    exportUpdate(): Uint8Array;
    importUpdate(update: Uint8Array): void;
    exportSnapshot(): Uint8Array;
    importSnapshot(data: Uint8Array): void;
    reset(): void;
    destroy(): void;
}

export interface IVaultSyncService {
    initialize(loroClasses: { LoroText: any }): void;
    applyToDisk: any; // Debounced
    handleLocalRename(oldPath: string, newPath: string): Promise<any>;
    handleLocalDelete(path: string): Promise<void>;
    handleLocalModify(file: TAbstractFile): Promise<void>;
    getOrCreateNode(path: string, isFolder: boolean): LoroTreeNode | undefined;
    bootstrapGenesisVault(): Promise<void>;
    auditDisk(): Promise<void>;
    isRemoteUpdate: boolean;
}

export interface ITreeIndexService {
    getPath(node: LoroTreeNode): string;
    getIDByPath(path: string): string | undefined;
    updateCache(path: string, nodeId: string): void;
    deleteCache(path: string): void;
    clearCache(): void;
    syncCache(newCache: Map<string, string>): void;
    getNodeById(nodeId: string): LoroTreeNode | undefined;
    getNodeByPath(path: string): LoroTreeNode | undefined;
}
