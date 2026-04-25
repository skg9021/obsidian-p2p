/**
 * Generic interface for a Batched Mailbox Backend.
 *
 * A Mailbox Backend stores batched Yjs CRDT deltas so that offline peers
 * can catch up on missed updates upon boot. Implementations include
 * Firebase REST and Upstash Redis Streams.
 *
 * Design Pattern: Strategy Pattern — concrete implementations are
 * swappable at runtime based on user settings.
 */
export interface MailboxBackend {
    /**
     * Initialize the backend (authenticate, resolve vault ID, etc.).
     * Called once during plugin load.
     */
    initialize(): Promise<void>;

    /**
     * Push a batched Yjs update delta to the remote mailbox.
     * @param delta - Base64-encoded Yjs update binary
     * @param peerId - Identifier of the peer sending the update
     */
    pushDelta(delta: string, peerId: string): Promise<void>;

    /**
     * Pull all deltas from the mailbox that were added after `sinceId`.
     * If `sinceId` is null, fetches all available deltas.
     * @param sinceId - Opaque cursor/ID from the last successfully processed delta
     * @returns An array of deltas with their IDs, ordered oldest-first
     */
    pullDeltas(sinceId: string | null): Promise<MailboxDelta[]>;

    /**
     * Purge old deltas from the mailbox (Leader-only, called after S3 snapshot).
     * Implementations should trim/delete entries up to the given ID.
     * If `upToId` is null, purge everything.
     */
    purge(upToId: string | null): Promise<void>;

    /**
     * Test the connection to the backend using current credentials.
     * Expected to return true if successful, or throw an error if failed.
     */
    testConnection?(): Promise<boolean>;

    /**
     * Tear down connections and listeners.
     */
    destroy(): void;
}

/**
 * Represents a single delta entry fetched from a mailbox backend.
 */
export interface MailboxDelta {
    /** Opaque, backend-specific ID (e.g., Redis Stream ID or Firebase push key) */
    id: string;
    /** Base64-encoded Yjs update binary */
    delta: string;
    /** Identifier of the peer that pushed this delta */
    peerId: string;
}
