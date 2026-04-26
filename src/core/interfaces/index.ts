import { App, TFile, TAbstractFile, Events, Plugin } from 'obsidian';
import { LoroDoc, LoroTree, LoroMap, EphemeralStore, LoroTreeNode } from 'loro-crdt';
import { PeerInfo, ConnectionStatus } from './p2p-types';
import { P2PSettings } from '../../settings';
import { NoteLocalMeta } from '../../adapters/storage/blob-storage';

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
    /** Purges all blobs and metadata whose NodeIDs are not in the provided set. */
    garbageCollect(activeIds: Set<string>): Promise<void>;
}

export interface IProviderManager {
    setupLoro(core: ILoroCore, ephemeral: EphemeralStore): void;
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
    applyToDisk(): Promise<void>;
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
 * ISyncableDocument: Bridge to the CRDT document state.
 * Decoupled from specific CRDT implementations (like Loro or Automerge).
 * Manages the hierarchical tree structure and associated metadata.
 */
export interface ISyncableDocument {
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
}

/**
 * IVaultWatcher: Platform-specific file system observer.
 * Responsible for detecting local changes and notifying the Reconciler.
 */
export interface IVaultWatcher {
    /** Registers a callback for file system events. */
    onEvent(cb: (event: VaultEvent) => void): void;
    /** Prevents the next event for a specific path from being emitted (Echo Suppression). */
    ignoreNext(path: string): void;
    /** Starts the underlying file system listener. */
    start(): void;
    /** Stops the underlying file system listener. */
    stop(): void;
}

export type VaultEvent = {
    type: 'create' | 'modify' | 'delete' | 'rename';
    path: string;
    oldPath?: string;
    isFolder: boolean;
};
