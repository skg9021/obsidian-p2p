import { ConnectionStatus, NoteUpdatePayload, NotePushPayload, NoteResetPayload } from './p2p-types';
import { NoteLocalMeta } from './storage';
import { IDestroyable } from './index';
import { P2PSettings } from '../../settings';

/**
 * SyncMessage: Discriminated union of all P2P protocol messages.
 * This defines the standard "wire protocol" for the Obsidian P2P plugin.
 * Every message sent over any INetworkAdapter must conform to this type.
 */
export type SyncMessage =
    // --- Loro CRDT Core Protocol ---
    /** Loro CRDT binary update (partial) */
    | { type: 'update', payload: Uint8Array }
    /** Loro CRDT full snapshot */
    | { type: 'loro-snap', payload: Uint8Array }
    /** Loro Sync Hello (version vector exchange) */
    | { type: 'loro-sync-h', payload: Uint8Array }
    /** Loro Sync Panic (unrecoverable protocol error) */
    | { type: 'loro-sync-p', payload: PanicPayload }
    /** Request for Loro Version Vector (VV) for a document */
    | { type: 'sync-vv-req', payload: Uint8Array }
    /** Response containing Loro Version Vector (VV) */
    | { type: 'sync-vv-res', payload: Uint8Array }

    // --- File & Node Metadata (Registry Layer) ---
    /** File probe (check if peer has a specific note/file by path or hash) */
    | { type: 'f-probe', payload: string }
    /** Response to file probe with file hash/version metadata */
    | { type: 'f-probe-res', payload: ProbeResponsePayload }
    /** Lightweight note metadata update (name, status) */
    | { type: 'n-upd', payload: NoteUpdatePayload }
    /** Push full note state/content to a peer */
    | { type: 'n-push', payload: NotePushPayload }
    /** Request a specific note's content from a peer */
    | { type: 'n-req', payload: string }
    /** Snapshot of a specific note's CRDT state */
    | { type: 'n-snap', payload: { nodeId: string, snapshot: Uint8Array } }
    /** Sync entire vault manifest (node-to-path mapping) */
    | { type: 'n-manifest', payload: Record<string, NoteLocalMeta> }
    /** Command to reset/re-sync a specific note due to inconsistency */
    | { type: 'n-reset', payload: NoteResetPayload }
    /** Request for a specific note's Version Vector */
    | { type: 'n-vv-req', payload: { nodeId: string, vv: Uint8Array } }
    /** Response with updates missing from the requested note's VV */
    | { type: 'n-vv-res', payload: { nodeId: string, update: Uint8Array } }

    // --- Presence & Awareness ---
    /** Ephemeral peer state (full presence object) */
    | { type: 'presence', payload: PresencePayload }
    /** Ephemeral cursor position update (partial) */
    | { type: 'cursor', payload: CursorPayload }
    /** Ephemeral awareness state update (partial) */
    | { type: 'awareness', payload: AwarenessPayload }

    // --- Configuration & Settings ---
    /** Request for shared plugin configuration/keys */
    | { type: 'config-req', payload: ConfigReqPayload }
    /** Broadcast shared configuration/settings for bootstrapping */
    | { type: 'config-share', payload: ConfigSharePayload };

/** 
 * Payload for loro-sync-p (Panic).
 * Used when a peer encounters a state it cannot reconcile.
 */
export interface PanicPayload {
    /** Human-readable error message */
    message?: string;
    /** Protocol-specific error code */
    code?: string;
}

/** 
 * Selection range or cursor position in an editor.
 * Positions are character offsets from start of document.
 */
export interface SelectionRange {
    /** The start of the selection/cursor */
    anchor: number;
    /** The end of the selection (same as anchor for cursor) */
    head: number;
}

/** 
 * Payload for f-probe-res (File Discovery Response).
 * Allows peers to compare file versions without sending full content.
 */
export interface ProbeResponsePayload {
    /** Hash of the file content for integrity check */
    hash: string;
    /** Loro peer/doc identifier associated with this version */
    loroId: string;
}

/** 
 * Payload for presence (Peer identity and ephemeral state).
 * Sent periodically or on state change to provide "live" collaboration feel.
 */
export interface PresencePayload {
    /** Unique Loro PeerId string for the peer */
    id: string; 
    /** Display name of the user */
    name: string;
    /** Optional IP address for LAN discovery */
    ip?: string;
    /** Optional port for direct socket communication */
    port?: number;
    /** Whether this peer claims to be the room host/leader */
    isHost?: boolean;
    /** User's assigned color for cursor markers */
    color?: string;
    /** Current cursor/selection in the active file */
    selection?: SelectionRange; 
    /** Relative path of the file currently open in their editor */
    activeFile?: string; 
}

/**
 * Payload for cursor updates (Partial presence).
 */
export interface CursorPayload {
    /** Unique Loro PeerId string for the peer */
    id: string;
    /** Current cursor/selection in the active file */
    selection: SelectionRange;
    /** Relative path of the file currently open in their editor */
    activeFile?: string;
}

/**
 * Payload for generic awareness updates.
 */
export interface AwarenessPayload {
    /** Unique Loro PeerId string for the peer */
    id: string;
    /** Arbitrary awareness data */
    [key: string]: any;
}

/** 
 * Payload for config-req (Request for shared configuration).
 * Allows a new peer to quickly bootstrap their settings from a trusted host.
 */
export interface ConfigReqPayload {
    /** Specific setting keys being requested */
    requestedKeys?: string[];
}

/** 
 * Payload for config-share (Sharing plugin settings/config).
 * Synchronizes non-sensitive plugin settings across the P2P network.
 */
export interface ConfigSharePayload {
    /** The settings object being shared */
    settings: Partial<P2PSettings>;
    /** Version of the configuration for conflict resolution */
    version: number;
}

/**
 * INetworkAdapter: Generic interface for a network transport strategy.
 * 
 * Implementations (e.g., TrysteroAdapter) act as "dumb" transport pipes.
 * They are responsible for low-level connection logic but are agnostic
 * to the actual content of SyncMessages.
 */
export interface INetworkAdapter extends IDestroyable {
    /** Unique identifier for the strategy (e.g. 'webrtc', 'mqtt', 'local'). */
    readonly id: string;

    /** 
     * Connects to a room or network with the provided settings.
     * @param roomName The unique identifier for the P2P room.
     * @param settings Plugin settings containing credentials or config.
     */
    connect(roomName: string, settings: P2PSettings): Promise<void>;

    /** Gracefully disconnects from the room or network. */
    disconnect(): Promise<void>;

    /** 
     * Broadcasts a message to all connected peers on this adapter.
     * @param msg Conformant SyncMessage envelope.
     */
    broadcast(msg: SyncMessage): void;

    /** 
     * Sends a targeted message to a specific peer.
     * @param msg Conformant SyncMessage envelope.
     * @param peerId Adapter-specific unique peer identifier.
     */
    send(msg: SyncMessage, peerId: string): void;

    /** 
     * Registers a callback for incoming messages.
     * @param cb Callback receiving the message and the sender's peerId.
     */
    onMessage(cb: (msg: SyncMessage, peerId: string) => void): void;

    /** 
     * Registers a callback for when a new peer joins the adapter's scope.
     * @param cb Callback receiving the new peer's ID.
     */
    onPeerJoin(cb: (peerId: string) => void): void;

    /** 
     * Registers a callback for when a peer leaves the adapter's scope.
     * @param cb Callback receiving the departed peer's ID.
     */
    onPeerLeave(cb: (peerId: string) => void): void;

    /** Returns the list of raw peer IDs currently discovered by this adapter. */
    getPeers(): string[];

    /** Returns the current connection status of the adapter. */
    getStatus(): ConnectionStatus;
}

/**
 * INetworkManager: Aggregates multiple INetworkAdapters.
 * 
 * Acts as the primary P2P interface for the application, multiplexing
 * outgoing broadcasts across all adapters and demultiplexing incoming
 * events into a single stream.
 */
export interface INetworkManager extends IDestroyable {
    /** 
     * Registers a new network adapter and begins listening for its events.
     * @param adapter Implementation of INetworkAdapter.
     */
    registerAdapter(adapter: INetworkAdapter): void;

    /** Returns all registered network adapters. */
    getAdapters(): INetworkAdapter[];

    /** Returns a specific network adapter by its unique identifier. */
    getAdapter(id: string): INetworkAdapter | undefined;

    /** 
     * Connects all registered adapters to a room.
     * @param roomName The P2P room identifier.
     * @param settings Plugin settings.
     */
    connectAll(roomName: string, settings: P2PSettings): Promise<void>;

    /** Disconnects all registered adapters and stops communication. */
    disconnectAll(): void;

    /** 
     * Broadcasts a message across ALL active adapters.
     * @param msg Conformant SyncMessage envelope.
     */
    broadcast(msg: SyncMessage): void;

    /** 
     * Sends a message to a specific peer.
     * @param msg Conformant SyncMessage envelope.
     * @param peerId Unique peer identifier.
     * @param adapterId Optional specific adapter to use. If omitted, manager will try all.
     */
    send(msg: SyncMessage, peerId: string, adapterId?: string): void;

    /** 
     * Aggregated message event listener.
     * @param cb Callback receiving the message, peerId, and the adapter it arrived on.
     */
    onMessage(cb: (msg: SyncMessage, peerId: string, adapterId: string) => void): void;

    /** 
     * Aggregated peer join event listener.
     * @param cb Callback receiving peerId and the adapter it joined on.
     */
    onPeerJoin(cb: (peerId: string, adapterId: string) => void): void;

    /** 
     * Aggregated peer leave event listener.
     * @param cb Callback receiving peerId and the adapter it left.
     */
    onPeerLeave(cb: (peerId: string, adapterId: string) => void): void;

    /** 
     * Returns all active peers across all adapters.
     * Includes metadata about which adapter the peer is reachable on.
     */
    getPeers(): Array<{ peerId: string; adapterId: string }>;
}
