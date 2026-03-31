export interface PeerInfo {
    id: string; // Loro PeerIdStr
    name: string;
    ip?: string;
    port?: number;
    source: 'local' | 'internet' | 'both' | 'unknown';
    isHost?: boolean;
    peerId?: string; // Trystero/Signaling ID (often same as Loro PeerId if we set it)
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
    hash: string;
    type: 'file' | 'folder';
    peer_id: string;
    lamport: number;
}

export interface NoteUpdatePayload {
    nodeId: string;
    update: Uint8Array;
}

export interface NoteSyncRequestPayload {
    nodeId: string;
    vv: Uint8Array; // Encoded Loro VersionVector
}

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
