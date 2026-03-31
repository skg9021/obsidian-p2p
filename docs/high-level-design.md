# High-Level System Architecture

## Overview
The Obsidian P2P Sync Engine is a local-first, peer-to-peer synchronization system built on top of the **Loro CRDT** library. It provides real-time collaboration and offline reconciliation logic across multiple devices without a central server.

---

## Component Diagram

```mermaid
graph TD
    A[Obsidian Vault] <--> B[VaultSyncService]
    B <--> C[LoroCore]
    C --> D[vault_structure]
    C --> E[vault_registry]
    C --> F[presenceMap]
    
    C <--> G[SyncOrchestrator]
    G <--> H[ProviderManager]
    H <--> I[WebRTC Strategy]
    H <--> J[MQTT Strategy]
    H <--> K[Local Strategy]
    
    I <--> L((P2P Swarm))
    J <--> L
    K <--> L
```

---

## Data Model (The Loro Doc)
The `LoroDoc` is the single source of truth. It is replicated across all peers.
- **`vault_structure` (Tree)**: Defines where files and folders sit in the hierarchy.
- **`vault_registry` (Map)**: Stores metadata (filename, hash, peerId, lamport) indexed by `TreeID`.
- **`presenceMap` (Map)**: Tracks peer names and connection details.

---

## Sync Lifecycle

### 1. Local Interceptor (Milestone 1)
- Watches Obsidian events (`create`, `modify`, `rename`, `delete`).
- Transactions are buffered (100ms) and committed to Loro.
- **Genesis Bootstrap**: A full deep-scan of the physical vault to populate Loro for the first time.

### 2. The Sync Pipeline (Milestone 2)
- **Catch-Up Phase**: Upon connection, peers exchange `Frontiers` to calculate the missing delta.
- **Live Phase**: Once caught up, peers stream micro-deltas (blind push) on every keystroke.
- **Self-Healing**: If a delta fails, a `SYNC_PANIC` resets the peer's routing cache.

### 3. Collision Resolution (Milestone 3)
- **Dedup Engine**: A deterministic algorithm runs during "Silence" periods or Catch-Up.
- **Sorting**: Oldest node (by Lamport clock) wins the path.
- **Divergence**: Losers are renamed to `Filename (Conflict - PeerName@PeerID).ext`.

---

## Security & Privacy
- **Room Secrecy**: The `secretKey` acts as the room name and potentially the encryption key for all data.
- **Local-Only**: Data stays on the peers or in the user's S3 bucket (if configured as a backup).
