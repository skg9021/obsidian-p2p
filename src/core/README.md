# `src/core/` — Node-Runnable Sync Core

## Boundary Invariant
`src/core/**` MUST NOT import `obsidian`, `svelte`, `svelte/*`, `src/adapters/**`, `src/ui/**`, `src/utils/logger`, `src/settings*`, or `src/main`. This boundary is enforced by `.eslintrc.cjs` (`npm run lint:core`) and verified in plain Node by `npm run test:smoke` (`scripts/core-smoke.mjs`).

**Global R1 Invariant:** Nothing in `src/core/**` deletes bucket objects (`ObjectStore` intentionally omits `delete`).

## Entry Points
- `ports.ts` — All external port interfaces (`ObjectStore`, `LocalStore`, `DiskPort`, `SecureStore`, `PlatformEnv`, `EditorPort`, `Clock`, `Random`, `Logger`), `ObjectStoreError`, and `BucketMetadata`.
- `sync-core.ts` — `createSyncCore({ ports, vaultId, settings, ... }) → SyncCore` composition root wiring model, view, bridge, outbox, uploader, verifier, poller, compactor, content fetcher, diagnostics, and optional history provider.
- `index.ts` — Public core exports (`createSyncCore`, `SyncCore`, port types, and core module exports).

## 5-Subdirectory Core Layout
- `model/` — Deterministic `docIdFor` (`doc-id.ts`), genesis content (`genesis.ts`), `VaultModel` (`vault-model.ts`), LRU-cached `NoteStore` (`note-store.ts`), and pure `computeView` (`tree-view.ts`).
- `bridge/` — `DiskBridge` (`disk-bridge.ts`: 3-way merge via `forkAt(base.frontier)`, strictly read-only placeholders, exact-hash rename detection) and `VaultFilter` (`vault-filter.ts`).
- `sync/` — Signed `OP2P` envelopes & key builders (`envelope.ts`), Ed25519 `DeviceIdentity` (`device-identity.ts`), crash-safe `Outbox` (`outbox.ts`), create-only `Uploader` (`uploader.ts`), `BatchVerifier` (`verifier.ts`), `Poller` (`poller.ts`), cumulative manifests / sequential `Compactor` / `mirror/` writer (`compactor.ts`), on-demand `ContentFetcher` (`content-fetcher.ts`), and `LogBuffer` / `BackupStatusObservable` (`diagnostics.ts`).
- `history/` — `HistoryService` (`history.service.ts`), `HistoryCollator` (`history-collator.ts`), `history-types.ts`, and `history-utils.ts`.
- `testing/` — In-memory test doubles (`InMemoryObjectStore` with fault injection, `InMemoryLocalStore`, `MemoryDisk`).
