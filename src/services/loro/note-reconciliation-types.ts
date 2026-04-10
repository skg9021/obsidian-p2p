/**
 * Represents a single note that needs content-level CRDT reconciliation
 * after a top-level doc merge.
 */
export interface NoteReconciliationRequest {
  /** The Loro Node ID string (e.g. "13070996900905256228:7") */
  nodeId: string;
  /** The vault-relative path (e.g. "Untitled.md") */
  path: string;
  /** The hash currently in our local vaultRegistry */
  localHash: string;
  /** The hash the remote peer advertised (from the merged registry) */
  remoteHash: string;
  /** Timestamp when this request was created (for timeout calculation) */
  requestedAt: number;
  /** Whether the n-sync-res response has been received and merged */
  resolved: boolean;
}
