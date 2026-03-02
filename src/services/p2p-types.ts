
export interface PeerInfo {
    name: string;
    ip?: string;
    clientId: number;
    source: 'local' | 'internet' | 'both' | 'unknown';
    isHost?: boolean;
}

export interface PeerState {
    name: string;
    ip?: string;
    isHost?: boolean;
    [key: string]: any;
}

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
