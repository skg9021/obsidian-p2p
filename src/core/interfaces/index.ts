import { App, TFile, TAbstractFile, Events, Plugin } from 'obsidian';
import { LoroDoc, LoroTree, LoroMap, EphemeralStore, LoroTreeNode } from 'loro-crdt';
import { PeerInfo, ConnectionStatus, SignalingStatus } from './p2p-types';
import { P2PSettings } from '../../settings';
import { NoteLocalMeta, IDocStorage, IMetadataStorage, IMappingStorage } from './storage';

export { LoroDoc, LoroTree, LoroMap, EphemeralStore, LoroTreeNode };
export { PeerInfo, ConnectionStatus, SignalingStatus };
export { P2PSettings };
export { NoteLocalMeta, IDocStorage, IMetadataStorage, IMappingStorage };

/**
 * INodeMetadata: Standard metadata for a node shared across the CRDT document.
 */
export interface INodeMetadata {
    /** The display name of the file or folder (with extension). */
    filename: string;
    /** Whether the node represents a file or a folder. */
    type: 'file' | 'folder';
    /** Creation timestamp (ms). */
    ctime: number;
    /** Last modification timestamp (ms). */
    mtime: number;
    /** Optional content hash for cross-peer verification. */
    hash?: string;
    /** Extensibility for future features. */
    [key: string]: any;
}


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
export interface ISystemStateTracker extends IDestroyable {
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
    buildManifest(): Promise<Record<string, NoteLocalMeta>>;
    /** Removes local metadata for a deleted note. */
    deleteNoteMeta(nodeId: string): Promise<void>;
    /** Replaces a note's doc entirely with a snapshot (Adopt Frontiers). */
    replaceDoc(nodeId: string, snapshot: Uint8Array): Promise<void>;
    /** Purges all blobs and metadata whose NodeIDs are not in the provided set. */
    garbageCollect(activeIds: Set<string>): Promise<void>;

    /** Mapping Persistence */
    getMapping(path: string): Promise<string | undefined>;
    putMapping(path: string, nodeId: string): Promise<void>;
    deleteMapping(path: string): Promise<void>;
    /** 
     * Retrieves all persisted path-to-NodeID mappings. 
     * Used during boot to re-hydrate the reconciliation state.
     */
    getAllMappings(): Promise<Map<string, string>>;
}

/**
 * IProviderManager: Orchestrates multiple P2P network strategies (e.g. Local, MQTT).
 * Manages peer discovery, connection state, and broadcasting.
 */
export interface IProviderManager {
    /** Connects the Loro CRDT core and ephemeral store to the provider system. */
    setupLoro(core: ILoroCore, ephemeral: EphemeralStore): void;
    /** Returns all registered network strategies. */
    getStrategies(): any[];
    /** Retrieves a specific strategy by ID. */
    getStrategy(id: string): any;
    /** Broadcasts a root CRDT update to all connected peers across all strategies. */
    broadcast(data: Uint8Array): void;
    /** Broadcasts a specific note's content update to all peers. */
    broadcastNoteUpdate(nodeId: string, update: Uint8Array): void;
    /** Broadcasts a batch of note content updates to all peers. */
    broadcastNotePush(batches: Array<{nodeId: string, update: Uint8Array}>): void;
    /** Registers a callback for when the set of active peers changes. */
    onPeersUpdated(cb: (peers: PeerInfo[]) => void): void;
    /** Returns the current list of discovered peers. */
    getPeers(): PeerInfo[];
    /** Retrieves the network provider associated with a specific Loro PeerID. */
    getPeerProvider(loroId: string): any;
    /** Connects all registered strategies to the specified room/network. */
    connectAll(roomName: string, settings: any): Promise<void>;
    /** Disconnects all network strategies. */
    disconnectAll(): void;
    /** Releases all networking resources. */
    destroy(): void;
    /** Broadcasts the local note manifest to all peers during handshake. */
    broadcastNoteManifest(manifest: Record<string, NoteLocalMeta>, targetPeerId?: string): void;
    /** Requests a full snapshot for a specific note from a peer. */
    sendNoteRequest(nodeId: string, peerId: string): void;
    /** Sends a full note snapshot to a specific peer. */
    sendNoteSnapshot(nodeId: string, snapshot: Uint8Array, peerId: string): void;
    /** Sends a VersionVector request for a specific note to a peer. */
    sendNoteVVReq(nodeId: string, vv: Uint8Array, peerId: string): void;
    /** Responds with a VersionVector-based delta for a specific note. */
    sendNoteVVRes(nodeId: string, update: Uint8Array, peerId: string): void;
    /** Sends a full note reset (snapshot) to a specific peer. */
    sendNoteReset(nodeId: string, resetHash: string, snapshot: Uint8Array, peerId: string): void;
    /** Registers a callback for incoming note-specific VV requests. */
    setNoteVVRequestCallback(cb: (nodeId: string, vv: Uint8Array, peerId: string) => void): void;
    /** Registers a callback for incoming note-specific VV responses. */
    setNoteVVResponseCallback(cb: (nodeId: string, update: Uint8Array, peerId: string) => void): void;
    /** Registers a callback for incoming note resets. */
    setNoteResetCallback(cb: (nodeId: string, resetHash: string, snapshot: Uint8Array, peerId: string) => void): void;
    /** Registers a callback for incoming note data requests. */
    setNoteRequestCallback(cb: (nodeId: string, peerId: string) => void): void;
}

/**
 * ILoroCore: The central WASM-backed Loro CRDT document manager.
 * Handles structural tree state and ephemeral presence data.
 */
export interface ILoroCore {
    /** Initializes the Loro engine with the loaded WASM module. */
    initialize(loro: any): Promise<void>;
    /** The main LoroDoc instance for persistent vault state. */
    doc: LoroDoc;
    /** The hierarchical tree manager within the root document. */
    tree: LoroTree;
    /** A shared map for storing metadata and configuration. */
    vaultRegistry: LoroMap;
    /** A shared map for real-time presence data (cursors, active files). */
    presenceMap: LoroMap;
    /** The ephemeral store for high-frequency, non-persistent sync. */
    ephemeral: EphemeralStore;
    /** The local PeerID represented as a string. */
    peerIdStr: string;
    /** Exports a partial update since the last sync. */
    exportUpdate(): Uint8Array;
    /** Imports a remote CRDT update. */
    importUpdate(update: Uint8Array): void;
    /** Exports the entire document as a snapshot. */
    exportSnapshot(): Uint8Array;
    /** Imports an entire document snapshot, replacing local state. */
    importSnapshot(data: Uint8Array): void;
    /** Resets the local document to an empty state. */
    reset(): void;
    /** Releases WASM resources. */
    destroy(): void;
}

export interface IVaultSyncService {
    initialize(loroClasses: { LoroText: any }): void;
    applyToDisk(): Promise<void>;
    handleLocalRename(oldPath: string, newPath: string): Promise<any>;
    handleLocalDelete(path: string): Promise<void>;
    handleLocalModify(file: TAbstractFile): Promise<void>;
    getOrCreateNode(path: string, isFolder: boolean): LoroTreeNode | undefined;
    bootstrapGenesisVault(): Promise<void>;
    auditDisk(): Promise<void>;
    isRemoteUpdate: boolean;
}

/**
 * ITreeIndexService: Provides fast bidirectional lookup between file paths and NodeIDs.
 * Maintains an in-memory cache synchronized with the CRDT tree.
 */
export interface ITreeIndexService {
    /** Computes the full file system path for a given Loro tree node. */
    getPath(node: LoroTreeNode): string;
    /** Finds the NodeID associated with a specific file system path. */
    getIDByPath(path: string): string | undefined;
    /** Updates the in-memory cache for a path/NodeID pair. */
    updateCache(path: string, nodeId: string): void;
    /** Removes a path from the lookup cache. */
    deleteCache(path: string): void;
    /** Completely clears the path index. */
    clearCache(): void;
    /** Synchronizes the cache with a new bulk mapping. */
    syncCache(newCache: Map<string, string>): void;
    /** Retrieves a Loro tree node by its unique ID. */
    getNodeById(nodeId: string): LoroTreeNode | undefined;
    /** Retrieves a Loro tree node by its file system path. */
    getNodeByPath(path: string): LoroTreeNode | undefined;
}

/**
 * IFileSystem: Primitive file system operations.
 * Decoupled from Obsidian (TFile, Vault, etc.) to allow unit testing and portability.
 * Implementation must ensure atomic writes to prevent data corruption.
 */
export interface IFileSystem {
    /** Reads a file's content as a UTF-8 string. */
    read(path: string): Promise<string>;
    /** Reads a file's content as raw bytes. */
    readBinary(path: string): Promise<Uint8Array>;
    /** Writes UTF-8 string content to a file. Overwrites if exists, creates if not. */
    write(path: string, content: string): Promise<void>;
    /** Writes raw bytes to a file. Overwrites if exists, creates if not. */
    writeBinary(path: string, content: Uint8Array): Promise<void>;
    /** Deletes a file or folder. Implementation handles trash vs hard-delete preference. */
    delete(path: string): Promise<void>;
    /** Moves or renames a file or folder. */
    rename(oldPath: string, newPath: string): Promise<void>;
    /** Checks if a path exists on the file system. */
    exists(path: string): Promise<boolean>;
    /** Creates a directory at the specified path, including parents if necessary. */
    mkdir(path: string): Promise<void>;
    /** Recursively lists all files and folders under a path. */
    listRecursive(path: string): Promise<{ path: string, isFolder: boolean, mtime: number, size: number }[]>;
    /** Gets metadata for a specific path. Returns undefined if path does not exist. */
    stat(path: string): Promise<{ mtime: number, size: number } | undefined>;
    /** Computes a SHA-256 hash of a file's content. */
    hash(path: string): Promise<string>;
}

/**
 * Interface for services that require explicit cleanup to prevent memory leaks or zombie event listeners.
 */
export interface IDestroyable {
    /**
     * Performs cleanup of the service.
     * Should be idempotent and safe to call multiple times.
     */
    destroy(): Promise<void> | void;
}

/**
 * Represents a document that can be synchronized across peers using CRDTs.
 */
export interface ISyncableDocument extends IDestroyable {
    /** Creates a new node in the tree. Returns the unique NodeID string. */
    createNode(parentId?: string): string;
    /** Moves a node to a new parent in the hierarchical tree. */
    moveNode(nodeId: string, parentId?: string): void;
    /** Marks a node as deleted in the CRDT. */
    deleteNode(nodeId: string): void;
    
    /** Retrieves metadata for a specific NodeID. Returns undefined if not found. */
    getMetadata(nodeId: string): INodeMetadata | undefined;
    /** Updates metadata for a specific NodeID. Overwrites existing values. */
    setMetadata(nodeId: string, meta: INodeMetadata): void;
    /** Removes all metadata for a specific NodeID. */
    deleteMetadata(nodeId: string): void;

    
    /** Retrieves the text content of a node (e.g. Markdown content). */
    getText(nodeId: string): Promise<string>;
    /** Updates the text content of a node using CRDT-safe operations. */
    setText(nodeId: string, content: string): Promise<void>;

    /** Retrieves the raw binary content of a node. */
    getBinary(nodeId: string): Promise<Uint8Array>;
    /** Updates the raw binary content of a node. */
    setBinary(nodeId: string, data: Uint8Array): Promise<void>;
    
    /** 
     * Re-calculates the content hash from the current CRDT state and updates the registry.
     * Use this after a remote merge to ensure the metadata reflects the converged state.
     */
    refreshMetadataHash(nodeId: string): Promise<void>;
    
    /** Returns all root NodeIDs in the document. */
    getRoots(): string[];
    /** Returns all child NodeIDs for a given parent. */
    getChildren(nodeId: string): string[];
    /** Returns the parent NodeID for a given child, or undefined if at root. */
    getParent(nodeId: string): string | undefined;
    
    /** The local PeerID as a string. */
    readonly peerId: string;
    /** Initializes the document connection (e.g. after WASM is loaded). */
    initialize(): void;
    /** Groups multiple CRDT operations into a single atomic update/transaction. */
    transact(cb: () => Promise<void> | void): Promise<void>;
    /** Registers a callback to be notified whenever remote changes are reconciled. */
    onRemoteChange(cb: (nodeId: string) => void): void;
    /** Removes a remote change callback. */
    offRemoteChange(cb: (nodeId: string) => void): void;

    /** Returns the list of all NodeIDs currently present in the global vault registry. */
    getAllRegistryNodeIds(): string[];
    /** Searches the registry for a node with the specific filename and optional parent. */
    findNodeByFilename(filename: string, parentId?: string): string | undefined;
}

/**
 * IVaultWatcher: Platform-specific file system observer.
 * Responsible for detecting local changes and notifying the Reconciler.
 */
export interface IVaultWatcher extends IDestroyable {
    /** Registers a callback for file system events. */
    onEvent(cb: (event: VaultEvent) => void): void;
    /** Prevents the next event for a specific path from being emitted (Echo Suppression). */
    ignoreNext(path: string): void;
    /** Starts the underlying file system listener. */
    start(): void;
    /** Stops the underlying file system listener. */
    stop(): void;
}

/**
 * VaultEvent: Represents a single atomic change in the Obsidian vault.
 */
export type VaultEvent = {
    /** The type of operation performed. */
    type: 'create' | 'modify' | 'delete' | 'rename';
    /** The target file or folder path. */
    path: string;
    /** The previous path (only for 'rename' events). */
    oldPath?: string;
    /** Whether the target is a directory. */
    isFolder: boolean;
};
