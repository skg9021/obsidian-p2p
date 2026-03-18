export interface PeerInfo {
    name: string;
    ip?: string;
    port?: number;
    clientId: number;
    peerId?: string; // Trystero/Signaling ID
    source: 'local' | 'internet' | 'both' | 'unknown';
    isHost?: boolean;
}

export interface PeerState {
    name: string;
    ip?: string;
    port?: number;
    isHost?: boolean;
    [key: string]: any;
}

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
