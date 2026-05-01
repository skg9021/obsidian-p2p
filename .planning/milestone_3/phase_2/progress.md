# Progress

- [x] Slice 1: Foundation - Storage Interfaces & Provider Renaming (#1)
  - [x] `src/core/interfaces/storage.ts` is created with `IDocStorage`, `IMetadataStorage`, and `IMappingStorage` definitions.
  - [x] `NoteLocalMeta` includes the `versionVector: Uint8Array` property.
  - [x] `IndexedDBBlobStorage` is renamed to `IndexedDBStorageProvider` in `src/adapters/storage/indexed-db.provider.ts`.
  - [x] `P2PBootstrapper` is updated to instantiate `IndexedDBStorageProvider`.
  - [x] The plugin builds without TypeScript errors.

- [x] Slice 2: Reconciliation Domain - Mapping Storage Migration (#2)
  - [x] `IndexedDBStorageProvider` implements `getMapping`, `putMapping`, `deleteMapping`, and `getAllMappings`.
  - [x] `TreeIndexService` is updated to accept `IMappingStorage`.
  - [x] `VaultReconciler` relies on `IMappingStorage` for path lookups.
  - [x] Unit tests for `VaultReconciler` pass using a mocked `IMappingStorage`.

- [/] Slice 3: Handshake Domain - Metadata Storage & Version Vector Caching (#3)
  - [ ] `IndexedDBStorageProvider` implements `getNoteMeta`, `putNoteMeta`, `getAllNoteMeta`, and `deleteNoteMeta`.
  - [ ] `NoteBlobService` (before its full rename) is updated to compute `doc.version().encode()` and save it via `putNoteMeta`.
  - [ ] The IndexedDB metadata store successfully persists the new `versionVector` array.
  - [ ] Existing sync handshakes function correctly with the updated metadata schema.

- [ ] Slice 4: Persistence Domain - DocStorage & DocRepository Refactoring (#4)
  - [ ] `IndexedDBStorageProvider` implements `load`, `save`, `loadSubdocs` (returns `[]`), and `remove`.
  - [ ] `NoteBlobService` is renamed to `DocRepository` (`src/core/engine/doc-repository.service.ts`).
  - [ ] `DocRepository` injects `IDocStorage` and `IMetadataStorage`.
  - [ ] `DocRepository.getVV(nodeId)` fetches the vector from `IMetadataStorage` if the doc is not in the RAM cache.
  - [ ] `SyncOrchestrator` is updated to depend on `DocRepository`.
  - [ ] The legacy `blob-storage.ts` interface file is completely deleted.
  - [ ] `SyncOrchestrator` unit tests pass with the new repository mock.