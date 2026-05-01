# Phase 2 Tasks

## Slice 1: Foundation - Storage Interfaces & Provider Renaming

### What to build
Define the new segregated storage interfaces (`IDocStorage`, `IMetadataStorage`, `IMappingStorage`) and the updated `NoteLocalMeta` type (including `versionVector`) in a new file `src/core/interfaces/storage.ts`. Rename `IndexedDBBlobStorage` to `IndexedDBStorageProvider`. Ensure the `Bootstrapper` uses the new class name and the plugin successfully compiles. This creates the compile-time foundation for the subsequent migrations.

### Acceptance criteria
- [x] `src/core/interfaces/storage.ts` is created with `IDocStorage`, `IMetadataStorage`, and `IMappingStorage` definitions.
- [x] `NoteLocalMeta` includes the `versionVector: Uint8Array` property.
- [x] `IndexedDBBlobStorage` is renamed to `IndexedDBStorageProvider` in `src/adapters/storage/indexed-db.provider.ts`.
- [x] `P2PBootstrapper` is updated to instantiate `IndexedDBStorageProvider`.
- [x] The plugin builds without TypeScript errors.

### User Stories Covered
- User Story 1: As a System Architect, I want `IDocStorage` to deal purely in binary `Uint8Array`s, so that I can trivially swap the IndexedDB backend for a pure file-system or remote S3 storage backend in the future without changing sync logic.

### Blocked by
None - can start immediately

---

## Slice 2: Reconciliation Domain - Mapping Storage Migration

### What to build
Fully implement the `IMappingStorage` interface inside `IndexedDBStorageProvider`. Update the `VaultReconciler` and `TreeIndexService` to explicitly inject and consume only `IMappingStorage` (rather than a generic blob storage). This vertical slice ensures the file system's path-to-NodeID lookups are completely isolated from CRDT document logic.

### Acceptance criteria
- [x] `IndexedDBStorageProvider` implements `getMapping`, `putMapping`, `deleteMapping`, and `getAllMappings`.
- [x] `TreeIndexService` is updated to accept `IMappingStorage`.
- [x] `VaultReconciler` relies on `IMappingStorage` for path lookups.
- [x] Unit tests for `VaultReconciler` pass using a mocked `IMappingStorage`.

### User Stories Covered
- User Story 4: As the Vault Reconciler, I want to interact strictly with an `IMappingStorage` interface, so that I can look up file paths without importing or mocking the heavy Loro CRDT document structures.

### Blocked by
- Blocked by Slice 1

---

## Slice 3: Handshake Domain - Metadata Storage & Version Vector Caching [x]
### What to build
Implement the `IMetadataStorage` interface in `IndexedDBStorageProvider`. Update the existing save routines so that whenever a Loro document is flushed to disk, its `versionVector` is extracted, encoded, and saved alongside its hash and frontiers into the metadata store.

### Acceptance criteria
- [x] `IndexedDBStorageProvider` implements `getNoteMeta`, `putNoteMeta`, `getAllNoteMeta`, and `deleteNoteMeta`.
- [x] `DocRepository` (renamed from NoteBlobService) is updated to compute `doc.version().encode()` and save it via `putNoteMeta`.
- [x] The IndexedDB metadata store successfully persists the new `versionVector` array.
- [x] Existing sync handshakes function correctly with the updated metadata schema.

### User Stories Covered
- User Story 2: As a Sync Orchestrator, I want to retrieve a document's Version Vector instantly from `IMetadataStorage`, so that manifest-based handshakes with peers complete in milliseconds, even for vaults with thousands of offline notes.

### Blocked by
- Blocked by Slice 1

---

## Slice 4: Persistence Domain - DocStorage & DocRepository Refactoring [x]

### What to build
Implement the `IDocStorage` interface in `IndexedDBStorageProvider` for pure binary persistence. Rename `NoteBlobService` to `DocRepository` and change its dependencies to inject `IDocStorage` and `IMetadataStorage`. Update the `DocRepository.getVV()` method to instantly return the cached version vector from `IMetadataStorage` instead of deserializing the binary blob. Finally, update `SyncOrchestrator` to consume `DocRepository`.

### Acceptance criteria
- [x] `IndexedDBStorageProvider` implements `load`, `save`, `loadSubdocs` (returns `[]`), and `remove`.
- [x] `NoteBlobService` is renamed to `DocRepository` (`src/core/engine/doc-repository.service.ts`).
- [x] `DocRepository` injects `IDocStorage` and `IMetadataStorage`.
- [x] `DocRepository.getVV(nodeId)` fetches the vector from `IMetadataStorage` if the doc is not in the RAM cache.
- [x] `SyncOrchestrator` is updated to depend on `DocRepository`.
- [x] The legacy `blob-storage.ts` interface file is completely deleted.
- [x] `SyncOrchestrator` unit tests pass with the new repository mock.

### User Stories Covered
- User Story 3: As a Developer, I want the `NoteBlobService` to act as an LRU `DocRepository`, so that multiple async requests for the same note do not inadvertently trigger redundant disk reads and CRDT instantiations.
- User Story 5: As a future Feature Developer, I want `IDocStorage` to natively support a `loadSubdocs()` method, so that I can easily implement block-level real-time collaboration for `.canvas` files.

### Blocked by
- Blocked by Slice 3
