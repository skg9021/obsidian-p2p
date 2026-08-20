# Core

## Overview
Contains the Obsidian-decoupled P2P synchronization core: shared type/protocol/storage contracts, the CRDT and network synchronization engine, and the filesystem-to-CRDT vault reconciler.

## Subdirectories & Boundaries
- `engine`: [./engine/README.md](./engine/README.md) - P2P synchronization runtime implementing WASM-backed Loro CRDT management, per-note `DocRepository`, multi-adapter `NetworkManager`, `SyncOrchestrator`, semantic conflict resolution, chunked binary `FileTransferService`, presence, history collation, leader election, encrypted config sharing, and lifecycle tracking.
- `interfaces`: [./interfaces/README.md](./interfaces/README.md) - Foundational TypeScript contracts, `SystemState` lifecycle enum, `SyncMessage` wire-protocol discriminated union, `MailboxBackend`, and storage/filesystem/network/CRDT abstractions.
- `reconciler`: [./reconciler/README.md](./reconciler/README.md) - Bidirectional filesystem-to-CRDT vault reconciler (`VaultReconciler`), path-to-node mapping/hash state (`ReconciliationState`), and syncable path filtering (`VaultFilter`).
