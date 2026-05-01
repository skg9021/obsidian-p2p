/**
 * PeerInfo: Representation of a discovered peer in the network.
 */
export interface PeerInfo {
    /** Unique Loro PeerId string for the peer */
    id: string; 
    /** User-defined display name */
    name: string;
    /** Local IP address (if discovered via LAN) */
    ip?: string;
    /** Local port (if discovered via LAN) */
    port?: number;
    /** Where this peer was discovered from */
    source: 'local' | 'internet' | 'both' | 'unknown';
    /** Whether this peer is acting as the network leader */
    isHost?: boolean;
    /** Transport-specific ID (e.g., Trystero peer ID) */
    peerId?: string; 
    /** Timestamp of last communication */
    lastSeen?: number;
    /** User's cursor/marker color */
    color?: string;
}

/**
 * PeerState: Ephemeral metadata shared by a peer.
 */
export interface PeerState {
    name: string;
    ip?: string;
    port?: number;
    isHost?: boolean;
    [key: string]: any;
}

/**
 * AssetRegistryEntry: Metadata for a binary asset.
 */
export interface AssetRegistryEntry {
    hash: string;
    size: number;
    type: string;
}

/**
 * TransferProgress: Status of an ongoing file/asset transfer.
 */
export interface TransferProgress {
    hash: string;
    filename: string;
    progress: number; // 0.0 - 100.0
    status: 'downloading' | 'uploading' | 'completed';
    peerId?: string;
}

/**
 * ConflictItem: Represents a node involved in a sync conflict.
 */
export interface ConflictItem {
    nodeId: string;
    path: string;
    filename: string;
}

/**
 * RegistryMetadata: Low-level metadata for a file/folder in the Loro tree.
 */
export interface RegistryMetadata {
    filename: string;
    type: 'file' | 'folder';
    peer_id: string;
    lamport: number;
    /** Content hash (MD5 for notes, SHA-256 for binaries) */
    hash?: string; 
    /** File size in bytes */
    size?: number; 
}

/**
 * NoteUpdatePayload: A partial CRDT update for a specific note.
 */
export interface NoteUpdatePayload {
    nodeId: string;
    update: Uint8Array;
}

/**
 * NotePushPayload: A batch of updates sent to a peer to bring them up to date.
 */
export interface NotePushPayload {
    batches: Array<{nodeId: string, update: Uint8Array}>;
}

/**
 * NoteResetPayload: Force-sync payload used when histories diverge but content is same.
 */
export interface NoteResetPayload {
    nodeId: string;
    resetHash: string;
    snapshot: Uint8Array;
}

/**
 * NoteVVPayload: Loro Version Vector for a specific note.
 */
export interface NoteVVPayload {
    nodeId: string;
    vv: Uint8Array;
}

/** Current connection state of a transport adapter */
export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
/** Current state of the signaling process */
export type SignalingStatus = 'idle' | 'searching' | 'running' | 'connecting' | 'connected' | 'error';
