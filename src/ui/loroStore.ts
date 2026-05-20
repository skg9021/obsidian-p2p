import { writable, type Writable } from 'svelte/store';
import type { PeerInfo, ConnectionStatus, TransferProgress, ConflictItem } from '../core/interfaces/p2p-types';
import type { LoroDoc } from 'loro-crdt';
import type { CollatedSession } from '../core/engine/history-collator';

export { CollatedSession };

export interface HistoryItem {
    peerId: string;
    peerName: string;
    timestamp: number;
    message: string;
    lamport: number;
    frontiers: any[];
    deps: any[];
}

export interface LoroState {
    peers: PeerInfo[];
    status: ConnectionStatus;
    lastUpdate: number;
    roomName: string;
    isSyncing: boolean;
    history: CollatedSession[];
    historyTitle: string; // To differentiate between Global Activity and Note History
    currentDoc: any; // The LoroDoc instance for the displayed history
    currentNodeId: string | null; // The Loro Node ID for the active note history
    isDetached: boolean;
    currentFrontiers: any[];
    activeTransfers: TransferProgress[];
    conflicts: ConflictItem[];
}

export const loroState: Writable<LoroState> = writable({
    peers: [],
    status: 'disconnected',
    lastUpdate: Date.now(),
    roomName: '',
    isSyncing: false,
    history: [],
    historyTitle: 'Global Activity',
    currentDoc: null,
    currentNodeId: null,
    isDetached: false,
    currentFrontiers: [],
    activeTransfers: [],
    conflicts: []
});

export const docStore: Writable<LoroDoc | null> = writable(null);

/**
 * Bridge function to update Svelte state from LoroService
 */
export function updateLoroState(patch: Partial<LoroState>) {
    loroState.update(s => ({ ...s, ...patch }));
}
