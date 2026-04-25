# High-Level Design (HLD): Modular Sync Architecture
**Milestone 3, Phase 1**

## 1. Introduction
This document outlines the architectural refactor of the P2P synchronization engine. The primary goal is to decouple the synchronization orchestration logic from platform-specific APIs (Obsidian) and specific CRDT implementations (Loro).

## 2. System Architecture

### 2.1 The Four-Layer Model
The system is organized into four hierarchical layers:

1.  **Wiring Layer (`P2PBootstrapper`)**:
    - Responsible for Dependency Injection.
    - Instantiates concrete adapters and injects them into services.
    - No business logic.

2.  **Orchestration Layer (`VaultReconciler`)**:
    - Central hub for bidirectional sync.
    - Implements strategy for Remote-to-Local and Local-to-Remote.
    - Handles path resolution, collisions, and ghost adoption.

3.  **State Layer (`ReconciliationState`, `VaultFilter`)**:
    - Maintains the mapping between NodeIDs and relative paths.
    - Filters syncable assets based on exclusion rules.

4.  **Adapter Layer (`IFileSystem`, `ISyncableDocument`, `IVaultWatcher`)**:
    - Concrete implementations for specific environments.
    - `ObsidianFileSystem`: Wraps Obsidian's Vault API.
    - `LoroSyncableDocument`: Wraps Loro CRDT operations.

## 3. Core Workflows

### 3.1 Bootstrap (Genesis Scan)
At startup, the `VaultReconciler` performs a full audit:
1. List all files recursively via `IFileSystem.listRecursive()`.
2. For each file not in `ReconciliationState`, attempt to find a matching NodeID in `ISyncableDocument` by path.
3. If no matching node exists, the file is a **Ghost File** and is adopted (new NodeID created).
4. Synchronize content hashes to ensure convergence.

### 3.2 Remote-to-Local (Apply)
When a remote peer updates a node:
1. `VaultReconciler` calculates the expected path.
2. Checks for **Path Collisions** (multiple nodes claiming the same name).
3. If collision exists, the node with the lexicographically larger ID is renamed with a conflict suffix.
4. The winner (or non-colliding node) is written to disk via `IFileSystem.write()`.
5. `IVaultWatcher.ignoreNext(path)` is called to prevent an echo loop.

### 3.3 Local-to-Remote (Capture)
When a local user edits a file:
1. `IVaultWatcher` emits a change event.
2. `VaultReconciler` resolves the `path` to a `NodeID`.
3. Updates the `ISyncableDocument` (Loro Tree) within a transaction.

## 4. Collision & Conflict Policies

| Scenario | Resolution Strategy |
| :--- | :--- |
| **Path Collision** | Deterministic suffixing: `Filename (Conflict [ID]).md`. Lower NodeID wins. |
| **Simultaneous Edit** | Loro CRDT handles character-level merging (OT/CRDT). |
| **Ghost File** | Automated adoption into the sync document. |
| **I/O Error** | Mark node as `InError` and skip; continue with remaining vault. |

## 5. Security & Safety
- **Atomic Writes**: All file writes must be atomic (e.g., `vault.process`) to prevent corruption.
- **Path Sanitization**: `VaultFilter` prevents access to hidden folders (`.obsidian`, `.trash`).
- **Memory Safety**: `ReconciliationState` is persisted to disk to maintain mappings across restarts.
