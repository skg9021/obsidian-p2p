# PRD: Robust P2P Handshake and Identity Persistence

**GitHub Issue**: https://github.com/skg9021/obsidian-p2p/issues/11


## Problem Statement

The current P2P synchronization logic suffers from a critical `Frontiers not found` error during the initial handshake. This occurs because the Loro CRDT engine cannot calculate a delta if it doesn't recognize the remote peer's frontiers or if the remote peer is an unknown entity in the local history. Additionally, ephemeral Peer IDs cause identity collisions and history bloat, while the sequential nature of note synchronization leads to lag when the user is actively editing a note that is buried in the sync queue.

## Solution

We will implement a resilient, multi-stage handshake protocol that falls back to Version Vector reconciliation if the lightweight Frontiers-based sync fails. We will also persist the Peer ID in `localStorage` to ensure a stable identity across sessions and implement a "Priority Lane" for the active Obsidian note to ensure immediate synchronization of the user's current work.

## User Stories

1. As an Obsidian user, I want my P2P sync to work reliably on boot without "Frontiers not found" errors, so that my notes are always up to date.
2. As a multi-device user, I want each of my devices to have a stable, unique identity, so that my edit history is clean and consistent.
3. As a user, I want my active note to sync instantly when I open it, even if other background notes are still being reconciled, so that I don't encounter conflicts.
4. As a user, I want the sync process to have a timeout, so that one "stuck" peer doesn't block my entire vault's synchronization.
5. As a developer, I want a human-readable device name associated with each peer, so that I can easily debug which device is sending which updates.
6. As a user, I want the root vault structure (folders and file registry) to sync before individual note contents, so that the vault layout is always preserved.
7. As a user, I want the system to automatically heal itself by requesting a full version vector if a delta update fails.

## Implementation Decisions

### 1. Persistent Peer Identity (LoroIdentityModule)
- **Module**: A new deep module `LoroIdentityManager`.
- **Decision**: Store the Loro Peer ID (a random `u64` generated at first boot) in `localStorage`.
- **Identity Format**: `randomID-hostname` (e.g., `82391-macbook-pro`).
- **Cleaning**: Hostnames will be sanitized to remove special characters and random suffixes.

### 2. Multi-Stage Handshake (HandshakeProtocolModule)
- **Phase 1 (hsk)**: Peer A sends its current Frontiers to Peer B.
- **Phase 2 (Escalation)**: If Peer B cannot find the frontiers (or fails `frontiersToVV`), it sends a `vv-req` (Version Vector Request).
- **Phase 3 (Full Sync)**: Peer A responds with its full Version Vector (`vv-res`), allowing Peer B to export a complete delta.
- **Watchdog**: A 10-second timeout for the handshake before reverting to a "waiting" state.

### 3. Priority Sync Lane (PrioritySyncModule)
- **Mechanism**: The `SyncOrchestrator` will maintain a prioritized list of note IDs.
- **Triggers**: When a user switches notes in Obsidian (`active-leaf-change`), that note's ID is bumped to the top of the queue.
- **Cascading**: Root doc (Tree) syncs first, then the Priority Note, then the rest of the Manifest.

### 4. Technical Contracts
- **Handshake Timeout**: 10 seconds.
- **Peer ID Type**: `BigInt` (serialized as string in storage).
- **Fallback**: If a specific note delta fails even after a successful root handshake, the system will fallback to a full snapshot exchange for that specific note.

## Testing Decisions

### 1. Mock Peer Interaction
- We will test the handshake state machine by mocking two peers with divergent histories and verifying that `vv-req` is triggered when `hsk` fails.
- **Reference**: `loro-trystero-provider.test.ts` (if existing, otherwise new pattern).

### 2. Persistence Verification
- Verify that `LoroService` correctly retrieves the same `peerId` after a simulated reload (clearing internal state but preserving `localStorage`).

### 3. Priority Queue Logic
- A unit test for the `PrioritySyncModule` to ensure that enqueued items with higher priority are returned first.

## Out of Scope
- Global conflict resolution UI (handled automatically by Loro CRDT).
- Block-level sync for large attachments (PDFs, images).
- Room-based access control (ACLs).

## Further Notes
- This implementation addresses the root cause of "zombie sync" states by ensuring that the underlying CRDT graph is always reconciled before content is exchanged.
