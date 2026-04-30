export interface PeerInfo {
    id: string; // Loro PeerIdStr
    name: string;
    ip?: string;
    port?: number;
    source: 'local' | 'internet' | 'both' | 'unknown';
    isHost?: boolean;
    peerId?: string; // Trystero/Signaling ID (often same as Loro PeerId if we set it)
    lastSeen?: number;
    color?: string;
}

export interface PeerState {
    name: string;
    ip?: string;
    port?: number;
    isHost?: boolean;
    [key: string]: any;
}

export interface AssetRegistryEntry {
    hash: string;
    size: number;
    type: string;
}

export interface TransferProgress {
    hash: string;
    filename: string;
    progress: number; // 0.0 - 100.0
    status: 'downloading' | 'uploading' | 'completed';
    peerId?: string;
}

export interface ConflictItem {
    nodeId: string;
    path: string;
    filename: string;
}

export interface RegistryMetadata {
    filename: string;
    type: 'file' | 'folder';
    peer_id: string;
    lamport: number;
    hash?: string; // Content hash (MD5 for notes, SHA-256 for binaries)
    size?: number; // File size in bytes
}

export interface NoteUpdatePayload {
    nodeId: string;
    update: Uint8Array;
}

/**
 * Payload for n-push message carrying a batch of updates.
 */
export interface NotePushPayload {
    batches: Array<{nodeId: string, update: Uint8Array}>;
}

/**
 * Payload for n-reset message Used to converge frontiers when content
 * is identical but histories differ.
 */
export interface NoteResetPayload {
    nodeId: string;
    resetHash: string;
    snapshot: Uint8Array;
}

/**
 * Payload for note-specific Version Vector request/response.
 */
export interface NoteVVPayload {
    nodeId: string;
    vv: Uint8Array;
}

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
export type SignalingStatus = 'idle' | 'searching' | 'running' | 'connecting' | 'connected' | 'error';
