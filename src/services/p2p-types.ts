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

export interface FileMetadata {
    hash: string;
    size: number;
    type: string;
    owners: string[]; // Loro Peer IDs that have this file
}

export interface NoteUpdatePayload {
    nodeId: string;
    update: Uint8Array;
}

export interface NoteSyncRequestPayload {
    nodeId: string;
    frontiers: Uint8Array; // Encoded Loro Frontiers
}

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
