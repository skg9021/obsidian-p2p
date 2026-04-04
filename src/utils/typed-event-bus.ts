import { LoroDoc } from 'loro-crdt';
import { PeerInfo } from '../services/p2p-types';

/**
 * Definition of all typed events in the system.
 */
export interface SystemEvents {
    'note:local-update': (nodeId: string, update: Uint8Array) => void;
    'note:remote-update': (nodeId: string, update: Uint8Array) => void;
    'note:sync-request': (nodeId: string, remoteVV: Uint8Array, peerId: string, strategyId: string) => void;
    
    'crdt:local-update': (update: Uint8Array) => void;
    
    'loro:history-updated': (history: any[], isDetached: boolean, frontiers: any[]) => void;
    'loro:peers-updated': (peers: PeerInfo[]) => void;
    'loro:doc-replaced': (doc: LoroDoc) => void;
    'loro:local-update': (update: Uint8Array) => void;
}

/**
 * A lightweight, strongly-typed Event Bus to replace the generic Obsidian 'Events'.
 * Prevents string-typos and enforces correct payload types across decoupled services.
 */
export class TypedEventBus {
    private listeners: { [K in keyof SystemEvents]?: Set<SystemEvents[K]> } = {};

    /**
     * Subscribe to a typed event.
     */
    public on<K extends keyof SystemEvents>(event: K, callback: SystemEvents[K]): void {
        if (!this.listeners[event]) {
            this.listeners[event] = new Set();
        }
        this.listeners[event]!.add(callback);
    }

    /**
     * Unsubscribe from a typed event.
     */
    public off<K extends keyof SystemEvents>(event: K, callback: SystemEvents[K]): void {
        this.listeners[event]?.delete(callback);
    }

    /**
     * Emit a typed event with its exact expected payload.
     */
    public trigger<K extends keyof SystemEvents>(event: K, ...args: Parameters<SystemEvents[K]>): void {
        const callbacks = this.listeners[event];
        if (callbacks) {
            for (const cb of callbacks) {
                try {
                    // @ts-ignore - The spread parameters are correctly mapped by TS
                    cb(...args);
                } catch (err) {
                    console.error(`[EventBus] Error in listener for event '${event}':`, err);
                }
            }
        }
    }
}
