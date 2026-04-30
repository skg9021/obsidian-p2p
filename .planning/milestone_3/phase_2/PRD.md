# PRD: Phase 2 - Decoupling the Storage Architecture

## Problem Statement

Currently, the persistence layer of the Obsidian P2P plugin (`IndexedDBBlobStorage`) acts as a monolithic data store. It handles three distinct, conceptually unrelated domains:
1. Binary persistence of CRDT Loro documents.
2. Fast-access local sync metadata (Content Hashes, Loro Frontiers) used by the Sync Engine for networking handshakes.
3. Path-to-NodeID mappings used by the `VaultReconciler` to connect Obsidian's file system to the CRDT structure.

Because these domains are tangled together under the legacy `IBlobStorage` and `INoteBlobService` interfaces, adding new features—such as Subdoc-aware Canvas block collaboration, offline Nostr relays, or alternative filesystem storage backends—is blocked. Furthermore, calculating Version Vectors for offline documents requires expensive runtime deserialization of binary CRDT blobs, acting as a performance bottleneck during sync handshakes.

## Solution

We will cleanly segregate the monolithic storage layer into three distinct, domain-driven interfaces:
1. **`IDocStorage`**: A pure, hierarchical CRDT persistence contract.
2. **`IMetadataStorage`**: An index for lightning-fast sync handshakes. We will solve the deserialization performance issue by proactively caching the CRDT `versionVector` directly in this metadata layer.
3. **`IMappingStorage`**: A simple key-value store for file path reconciliation.

Simultaneously, the existing `NoteBlobService` will be formally repositioned as the **`DocRepository`**—a centralized RAM cache manager that bridges the `SyncOrchestrator`'s requests by coordinating writes seamlessly between `IDocStorage` and `IMetadataStorage`.

## User Stories

1. **As a System Architect**, I want `IDocStorage` to deal purely in binary `Uint8Array`s, so that I can trivially swap the IndexedDB backend for a pure file-system or remote S3 storage backend in the future without changing sync logic.
2. **As a Sync Orchestrator**, I want to retrieve a document's Version Vector instantly from `IMetadataStorage`, so that manifest-based handshakes with peers complete in milliseconds, even for vaults with thousands of offline notes.
3. **As a Developer**, I want the `NoteBlobService` to act as an LRU `DocRepository`, so that multiple async requests for the same note do not inadvertently trigger redundant disk reads and CRDT instantiations.
4. **As the Vault Reconciler**, I want to interact strictly with an `IMappingStorage` interface, so that I can look up file paths without importing or mocking the heavy Loro CRDT document structures.
5. **As a future Feature Developer**, I want `IDocStorage` to natively support a `loadSubdocs()` method, so that I can easily implement block-level real-time collaboration for `.canvas` files.

## Implementation Decisions

### 1. Segregation of Interfaces (`src/core/interfaces/storage.ts`)
We will create a new, dedicated file for storage contracts:

```typescript
// 1. Pure CRDT Persistence
export interface IDocStorage {
    load(docId: string): Promise<Uint8Array | undefined>;
    save(docId: string, data: Uint8Array): Promise<void>;
    loadSubdocs(parentDocId: string): Promise<string[]>;
    remove(docId: string): Promise<void>;
}

// 2. Fast Sync Handshake Data
export interface NoteLocalMeta {
    hash: string;
    frontiers: Uint8Array;
    versionVector: Uint8Array; // Newly added to bypass expensive deserialization
    lastModified: number;
}

export interface IMetadataStorage {
    getNoteMeta(nodeId: string): Promise<NoteLocalMeta | undefined>;
    putNoteMeta(nodeId: string, meta: NoteLocalMeta): Promise<void>;
    getAllNoteMeta(): Promise<Map<string, NoteLocalMeta>>;
    deleteNoteMeta(nodeId: string): Promise<void>;
}

// 3. File System Reconciliation
export interface IMappingStorage {
    getMapping(path: string): Promise<string | undefined>;
    putMapping(path: string, nodeId: string): Promise<void>;
    deleteMapping(path: string): Promise<void>;
    getAllMappings(): Promise<Map<string, string>>;
}
```

### 2. Concrete Implementation Updates
- `IndexedDBBlobStorage` will be renamed to `IndexedDBStorageProvider` and will natively implement all three interfaces using different Object Stores within the same database connection.
- `NoteBlobService` will be conceptually refactored into the `DocRepository`. It will inject `(IDocStorage & IMetadataStorage)` and expose high-level LoroDoc access.
- When `DocRepository.flushSnapshot()` is called, it will synchronously save the raw bytes via `IDocStorage.save()` AND save the computed `hash`, `frontiers`, and `versionVector` via `IMetadataStorage.putNoteMeta()`.
- `VaultReconciler` and `TreeIndexService` will only inject `IMappingStorage`.

### 3. Revised Class Hierarchy Diagram

```mermaid
graph TD
    %% Core Sync & Reconciliation Layers
    SO[SyncOrchestrator]
    VR[VaultReconciler]
    TIS[TreeIndexService]

    %% RAM Cache / Manager Layer
    DR[DocRepository / NoteBlobService]
    
    %% Interface Layer
    IDS(«interface»<br/>IDocStorage)
    IMS(«interface»<br/>IMetadataStorage)
    IMap(«interface»<br/>IMappingStorage)
    
    %% Concrete Implementation Layer
    IDB[IndexedDBStorageProvider]
    
    %% Relationships
    SO -->|Requests LoroDocs & Manifests| DR
    DR -->|Manages Bytes| IDS
    DR -->|Manages Sync Indexes| IMS
    
    VR -->|Updates Paths| IMap
    TIS -->|Reads Paths| IMap
    
    IDS -.->|Implemented by| IDB
    IMS -.->|Implemented by| IDB
    IMap -.->|Implemented by| IDB
```

### 4. Folder Structure Changes
- **DELETE**: `src/adapters/storage/blob-storage.ts`
- **NEW**: `src/core/interfaces/storage.ts`
- **RENAME**: `src/adapters/storage/indexed-db.storage.ts` -> `src/adapters/storage/indexed-db.provider.ts`
- **RENAME**: `src/core/engine/note-blob.service.ts` -> `src/core/engine/doc-repository.service.ts` (along with interface `INoteBlobService` -> `IDocRepository`)
- **MODIFY**: `src/bootstrapper.ts` to reflect the new class names and specific interface injections.

## Testing Decisions

- **Test Isolation**: A well-written test for `SyncOrchestrator` should no longer require mocking the entire file system or CRDT blob logic. We can inject a mock `IMetadataStorage` to simulate peer handshake scenarios instantly.
- **Modules to Test**:
  - `DocRepository`: Must verify that calling `getVV()` returns the cached version vector from `IMetadataStorage` without invoking `IDocStorage.load()`.
  - `IndexedDBStorageProvider`: Verify that writing to one interface (e.g., `IMappingStorage`) does not cross-pollinate or corrupt the object stores of another interface.
- **Prior Art**: We will model these tests similarly to how `tests/vault-reconciler.test.ts` isolates the `IFileSystem` interface.

## Out of Scope

- Implementing the Subdoc logic for `.canvas` files. The `loadSubdocs()` interface method will be defined and will return `[]` as a placeholder. The actual implementation belongs in a future Phase.
- Migrating network adapters (Trystero, Nostr, etc.). This is strictly Phase 3 work.

## Further Notes
By aggressively optimizing the Version Vector retrieval into the metadata layer, we eliminate the primary O(N) bottleneck during peer discovery handshakes, ensuring the plugin remains highly performant as users scale to thousands of notes.
