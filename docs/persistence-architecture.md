# Persistence Architecture: Binary Registry (.loro)

This document details the binary persistence layer used to maintain CRDT identity and sync state across Obsidian restarts.

## Overview
Unlike standard Obsidian plugins that store settings in a lightweight `data.json` file, this P2P plugin manages a complex CRDT "Mathematical Universe" (history, tombstones, and Lamport clocks). We use a dedicated binary snapshot file to ensure high performance and data integrity.

### Storage Location
- **Path**: `.obsidian/plugins/obsidian-plugin-p2p/vault-state.loro`
- **Format**: Raw Binary (Loro Snapshot mode)
- **Adapter**: Uses `app.vault.adapter` for direct filesystem access.

## Identity Integrity
The `.loro` snapshot is critical for avoiding the **"Frontier Not Found"** loop. By persisting the local `LoroDoc`, we preserve:
1.  **PeerID**: The unique identity of the local device.
2.  **Frontiers**: The current state of the global DAG (Version Vectors).
3.  **Tombstones**: Information about deleted files so they stay deleted.

## Persistence Lifecycle

### 1. Re-hydration (Bootup)
On startup, `LoroService` attempts to read the `vault-state.loro` file.
- If found: The plugin calls `importSnapshot()`. This re-binds all container handles (Tree, Registry, Presence) to the loaded state.
- If missing: The plugin initiates a "Genesis Bootstrap" (crawling the vault to create a fresh CRDT tree).

### 2. Durable Shutdown (Flush)
To prevent state corruption during Obsidian exits, we implement a **synchronous-style flush**.
- **Location**: `onunload()` hook in `main.ts`.
- **Action**: `loroService.flushRegistry()` is awaited before the plugin context is destroyed.
- **Race Condition Guard**: The debouncer is cancelled and the final `LoroCore.exportSnapshot()` is immediately committed to disk.

### 3. Active Debounce
Local edits in the vault trigger a debounced save operation.
- **Interval**: 5 seconds.
- **Rationale**: Balances disk I/O performance with data safety.

```mermaid
sequenceDiagram
    participant C as LoroCore
    participant S as LoroService
    participant D as Vault Adapter

    Note over C,D: Periodic Debounced Save
    C->>S: Local Update Event
    S->>S: debounce(5000ms)
    S->>C: exportSnapshot()
    C-->>S: Uint8Array
    S->>D: writeBinary('vault-state.loro')

    Note over C,D: Shutdown Flush
    S->>S: onunload()
    S->>S: cancel debouncer
    S->>S: flushRegistry() (Awaited)
```
