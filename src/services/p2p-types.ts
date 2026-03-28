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

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
