---
title: Architecture Decision — Decoupled Layer Boundaries (CRDT / Storage / Network / Editor)
date: 2026-04-24
context: gsd-explore session — refactoring motivation and design selection
---

# Architecture Decision: Decoupled Layer Boundaries

## Why This Was Decided

The codebase became difficult to reason about after several rapid feature cycles. The core
problems identified in an exploration session:

1. **CRDT, network, and editor layers are entangled.** `VaultSyncService` directly calls
   `this.app.vault.modify()`, `this.app.vault.trash()`, imports from `obsidian`, and even
   reaches into `(this.plugin as any).bootstrapper` for state checks — all inside what should
   be a pure CRDT reconciliation concern.

2. **Transport strategy is hardcoded.** `LoroProvider` calls `this.room.makeAction()` and
   `this.room.onPeerJoin()` directly. There is no interface between "send bytes to a peer"
   and "which transport delivers them." Adding a Nostr relay strategy or a server mode
   requires touching the provider internals.

3. **`interfaces.ts` itself imports from `obsidian` and `loro-crdt`.** The interface layer is
   not transport-neutral, making it impossible to use the CRDT core outside of Obsidian.

4. **New features are blocked.** Folder-scoped sync and per-room ACLs cannot be added cleanly
   without a clear seam between what the CRDT knows and what the network or file system knows.

5. **Open sourcing goal.** A contributor should be able to understand one layer without reading
   all three. Currently that is impossible.

**Decision: Refactor before adding features, not after.** Building folder scoping and room ACLs
on top of the entangled codebase would mean debugging them twice — once now, once after the
refactor. The refactor is the foundation.

---

## Models Evaluated

### Option A: BlockSuite `DocSource` model
BlockSuite (toeverything/blocksuite) uses a single unified interface for both local storage and
network peers:

```typescript
interface DocSource {
  pull(docId: string, state: Uint8Array): Promise<{ data: Uint8Array } | null>
  push(docId: string, data: Uint8Array): Promise<void>
  subscribe(cb: (docId: string, data: Uint8Array) => void): () => void
}
```

**Why rejected:** Loro's sync protocol is stateful and peer-addressed. The handshake
(frontiers exchange), manifest negotiation, VV-based delta export, and panic/snapshot
recovery are a conversation between two named peers — not a stateless request/response.
Forcing this into `pull/push/subscribe` would either leak Loro internals into the interface
or require reimplementing the protocol inside the source implementation. Also, binary file
transfer (probe/response protocol) has no natural home in this model.

### Option B: Automerge-Repo model (CHOSEN)
`automerge-repo` explicitly separates storage and network into two interfaces because they
have fundamentally different contracts:

- **StorageAdapter**: key-value, async load/save, no peer concept, stateful persistence
- **NetworkAdapter**: peer-aware, event-driven, streaming updates, session-oriented

**Why chosen:** This matches the semantic reality. Disk persistence and peer communication
are not the same thing. The Loro sync protocol (with peer IDs, frontiers, manifests, probes)
maps naturally to a `NetworkAdapter` contract. Persistence maps naturally to `IDocStorage`.

---

## Chosen Architecture: Four-Layer Model

```
┌─────────────────────────────────┐
│  Plugin Wiring Layer            │
│  main.ts, Bootstrapper          │
│  ONLY place with Obsidian API   │
│  Constructs + wires all layers  │
└───────────────┬─────────────────┘
                │
┌───────────────▼─────────────────┐
│  File Reconciler Layer          │
│  VaultReconciler                │
│  IFileSystem interface          │
│  ObsidianFileSystem (impl)      │
│  Reacts to CRDT events,         │
│  fires CRDT ops on file changes │
│  Zero network awareness         │
└───────────────┬─────────────────┘
                │ subscribes to CRDT change events
┌───────────────▼─────────────────┐
│  Sync Engine Layer              │
│  SyncEngine (orchestrator)      │
│  LoroCore (document state)      │
│  Loro sync PROTOCOL lives here  │
│  (handshake, manifests, panic)  │
│  Zero Obsidian awareness        │
└────────┬──────────────┬─────────┘
         │              │
┌────────▼──────┐  ┌────▼──────────────┐
│ IDocStorage   │  │ INetworkAdapter   │
│               │  │                   │
│ load(docId)   │  │ send(peer, msg)    │
│ save(docId,   │  │ broadcast(msg)     │
│   bytes)      │  │ onMessage(cb)      │
│ loadSubdocs   │  │ onPeerJoin(cb)     │
│   (docId)     │  │ onPeerLeave(cb)    │
└────────┬──────┘  └────┬──────────────┘
         │              │
┌────────▼──────┐  ┌────▼──────────────┐
│ IndexedDB     │  │ TrysteroAdapter   │
│ Storage       │  │ (wraps room;      │
│               │  │  mqtt/local/nostr │
│               │  │  = strategy cfg)  │
└───────────────┘  └───────────────────┘
```

### IDocStorage (hierarchical, not flat)

The storage contract must be **hierarchical** (subdoc-aware), not a flat key-value store.
This is required for two reasons:

1. **Current architecture**: the root LoroDoc (vault tree) is separate from per-note LoroDocs.
   Storage must handle both, with the root doc as the parent.

2. **Future: block-level collaboration** (Obsidian Canvas, visual boards). If a Canvas `.canvas`
   file is treated as a collection of blocks, each block is its own CRDT sub-document. This
   maps exactly to BlockSuite's subdoc model. `IDocStorage.loadSubdocs(parentDocId)` returns
   the list of child doc IDs that need to be loaded and connected.

```typescript
interface IDocStorage {
  // Load the state of a specific doc (returns null if not found)
  load(docId: string): Promise<Uint8Array | undefined>
  // Persist an update for a specific doc
  save(docId: string, data: Uint8Array): Promise<void>
  // Return the version vector for delta-export calculations
  getVersionVector(docId: string): Promise<Uint8Array>
  // Return child doc IDs for a parent (enables block-level subdocs)
  loadSubdocs(parentDocId: string): Promise<string[]>
  // Remove a doc and all its subdocs
  remove(docId: string): Promise<void>
}
```

Future implementations:
- `IndexedDBDocStorage` — current impl, wraps IndexedDBBlobStorage
- `ObsidianFSDocStorage` — stores each doc as a file in the vault (useful for portability)
- `BlockDocStorage` — per-block sub-documents for Canvas collaboration

### INetworkAdapter

```typescript
interface INetworkAdapter {
  readonly localPeerId: string
  send(toPeerId: string, message: SyncMessage): void
  broadcast(message: SyncMessage): void
  onMessage(cb: (fromPeerId: string, msg: SyncMessage) => void): () => void
  onPeerJoin(cb: (peerId: string, metadata: PeerMetadata) => void): () => void
  onPeerLeave(cb: (peerId: string) => void): () => void
  connect(config: NetworkConfig): Promise<void>
  disconnect(): void
}
```

`SyncMessage` is a discriminated union covering all protocol messages:
`loro-upd`, `loro-snap`, `loro-sync-h`, `n-manifest`, `n-upd`, `n-req`, `n-snap`,
`n-reset`, `f-probe`, `f-probe-res`, `sync-vv-req`, `sync-vv-res`, `presence`.

The Loro sync protocol (handshakes, manifests, panic) lives in `SyncEngine`, not in the
adapter. The adapter is a dumb message bus. `TrysteroAdapter` wraps the Trystero room;
`NetworkConfig` carries the strategy (mqtt/local/nostr) and room name.

### IFileSystem

```typescript
interface IFileSystem {
  read(path: string): Promise<string>
  readBinary(path: string): Promise<Uint8Array>
  write(path: string, content: string): Promise<void>
  writeBinary(path: string, data: Uint8Array): Promise<void>
  delete(path: string): Promise<void>
  rename(oldPath: string, newPath: string): Promise<void>
  exists(path: string): Promise<boolean>
  list(): Promise<FileEntry[]>
  watch(cb: FileSystemEvent => void): () => void
  ensureFolder(path: string): Promise<void>
}
```

`ObsidianFileSystem` is the sole implementation. `VaultReconciler` holds this interface.
No service below the reconciler layer ever imports from `obsidian`.

---

## Binary File Transfer

`FileTransferService` (probe/response protocol for binary assets) is a **separate network
concern** from CRDT sync. It must NOT be merged into `INetworkAdapter` or `IDocStorage`.
It represents a content-addressed file transfer sub-protocol and should remain a peer of
`SyncEngine` (both sit below the reconciler, both use `INetworkAdapter` for transport).

---

## Key Invariants (must be maintained after refactor)

1. Nothing below `VaultReconciler` imports from `obsidian`
2. Nothing below `SyncEngine` imports from `trystero` or any specific transport library
3. `Bootstrapper` is the ONLY place that instantiates concrete implementations and wires layers
4. `SyncEngine` knows the Loro sync protocol; `INetworkAdapter` knows nothing about Loro
5. `IDocStorage` is hierarchical (subdoc-aware) from day one, even if only IndexedDB implements it initially

---

## What This Unlocks

| Feature | Where it lives | Why clean now |
|---|---|---|
| Nostr relay support | `NetworkConfig` strategy field in `TrysteroAdapter` | No engine changes needed |
| Hub-and-spoke server | `ServerAdapter implements INetworkAdapter` | Drop-in replacement |
| Folder-scoped sync | `VaultReconciler` filter before CRDT node creation | No network awareness needed |
| Per-room ACLs | `INetworkAdapter` message gate | CRDT never sees unauthorized bytes |
| Canvas block collaboration | `IDocStorage.loadSubdocs()` + block-level LoroDoc | Storage contract already supports it |
| Unit testing sync logic | Mock `INetworkAdapter` + mock `IDocStorage` | No Obsidian, no Trystero required |
| Open source contributions | Clear layer boundaries, one layer readable independently | |
