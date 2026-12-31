# Core (`src/core/`)

## Overview & Zero-`obsidian` Boundary

`src/core/` contains the platform-independent serverless CRDT sync engine for R1+R2. It runs identically inside Obsidian (desktop and mobile) and plain Node (`npm run test:smoke`).

- **Strict import boundary:** `src/core/**` (including `src/core/members/**`) MUST NOT import `obsidian`, `svelte`, `src/adapters/**`, `src/ui/**`, `src/settings*`, `src/main`, or `src/utils/logger`. Enforced by `no-restricted-imports` in `.eslintrc.cjs` and verified by `npm run test:smoke`.
- **Port-driven I/O (`ports.ts`):** All external dependencies are injected through `ObjectStore` (`put`, `get`, `list` returning `ObjectEntry[]`, `head`, `delete`, `getBucketMetadata(prefix?)`), `LocalStore` (`notes | bases | outbox | meta | logs`), `DiskPort`, `SecureStore` (`get`, `set`, `delete`), `PlatformEnv`, `EditorPort`, `Clock`, `Random`, and `Logger`.
- **Facade (`sync-core.ts`, `index.ts`):** `createSyncCore` wires the submodules into `SyncCore`, exposing `core.members`, `status$`, `quarantine$`, `warnings$`, `downloadQueue$`, `notices$`, `retryQuarantine()`, `resolveAuthor(peer)`, `checkBucket()` (with versioning/lifecycle warnings), pending-join polling (60 s foreground interval while keeping sync paused), `onSyncHalted` (`'removed' | 'auth-denied'`), and redacted `exportDiagnostics()`.

## Submodules & Contracts

### `bridge/` — Disk-to-CRDT Bridge
- `disk-bridge.ts` (`DiskBridge`, `detectRenames`, placeholder helpers): Reconciles `DiskPort` changes with Loro docs using content-hash bases (`LocalStore('bases')`), detects renames without losing history, writes read-only placeholder frontmatter for unfetched files, routes binary hydration strictly through `ContentFetcher.fetchBlob`, and allocates deterministic bridge peers (`bridgePeer(publicKey, k)`, `1 <= k <= 4096`) for external edits tagged `external edit`.
- `vault-filter.ts` (`VaultFilter`): Excludes `.obsidian`, `.trash`, `.git`, OS metadata (`.DS_Store`, `desktop.ini`), and `p2p-diagnostics-*.json`, with optional `scopePrefix` logical/physical path mapping.

### `model/` — Vault & Note CRDTs
- `vault-model.ts` (`VaultModel`): Single Loro document (`VAULT_DOC_ID = 'vault'`) storing the folder/file tree, registry, and tombstones.
- `note-store.ts` (`NoteStore`): Lazy per-note Loro document store persisted in `LocalStore('notes')` with on-demand load/evict and `bridgeK` propagation into `Outbox`.
- `doc-id.ts` & `genesis.ts`: Deterministic `docIdFor(vaultId, path, registry)` and `genesisPeerFor(docId, text)` / `genesisUpdate` so concurrent same-path creates converge without conflict files.
- `tree-view.ts` (`computeView`): Pure projection from `VaultModel` to live disk paths (`ViewEntry`) plus `restored` / `merged-create` notices.

### `sync/` — Encrypted Bucket Sync, Verification, Compaction & GC
- `envelope.ts` & `device-identity.ts`: Signed `OP2P` v1 envelopes (`encryption: 'data-key' | 'sealed' | 'none'`, wire-exact header bytes as AEAD AAD, `(kind, encryption)` allowlist, R2 key builders; no `mirror/` key) and Ed25519/X25519 `DeviceIdentity` (`device-key`, `deriveMainPeer`, `formatFingerprint`).
- `store-utils.ts`: Shared `listAllKeys`, `listAllPrefixes`, `extractSegmentAfterPrefix`, `putCreateOnly`, and `sha256Hex`.
- `outbox.ts` & `uploader.ts`: Persistent `Outbox` and single-flight `Uploader` emitting XChaCha20-Poly1305 encrypted batches (`bridgeKs` capped at 64/batch, `memberHeads`), encrypted `blobs/`, and `uploadHeartbeat({ adopts })`; pauses when key ring is absent and halts on `403`.
- `verifier.ts` & `quarantine.ts`: Synchronous `BatchVerifier.verify` enforcing envelope signature, `expectedSeq`, membership + effective removal/adopted cutoff (`max(removed[d].cutoff, adoptedCutoffs[d])`), AEAD decryption, `header.parts` bounds, and Loro peer-ID proofs (`deriveMainPeer`, declared `bridgePeer`, or note-only single-change genesis). Rejected/premature batches persist in `Quarantine` (`LocalStore('meta', 'quarantine')`) and re-evaluate automatically on state changes or `retryQuarantine()`.
- `poller.ts`: Active-device polling (default 90 s; no blind `updates/` prefix discovery), tracking `contiguousAcceptedSeq`, `missingSeqs`, and `adoptedCutoffs`, detecting missing/overwritten updates against `globalCovered`, checking note `textHash` divergence, triggering `onNeedsNewEpoch` / `onSyncHalted`, and refreshing owner join requests every 15 minutes.
- `compactor.ts` & `content-fetcher.ts`: Owner-only `Compactor` rebuilding unfetched docs one at a time into encrypted content-addressed snapshots (`snapshots/docs/<docId>/<sha256>`) with `textHash` and owner-signed manifests; `loadMergedManifest` / `catchUpVault` ignore non-owner manifests (`ignored-manifest` warning) and verify wire hashes + owner signatures; `ContentFetcher` hydrates notes/blobs on demand, supports `freeUpSpace`, and runs divergence checks.
- `gc.ts` (`OwnerGarbageCollector`, `planCleanup`, `computeGlobalCovered`, `readLatestOwnerGcLog`): Owner-only weekly cleanup (daily at ≥ 75% quota) enforcing a 24-hour floor, `globalCovered` + `gcGraceDays` (180 d), 5,000-key / 100-page caps, O(1) owner-signed `gc-log` written before deleting, and a hard guard blocking deletion of `members/log/`, `gc-log/`, `blobs/`, and `vault.json`.
- `diagnostics.ts`: `BackupStatus` (`storage`, `lastOwnerSnapshotAt`, `quarantineCount`, `syncHaltedReason`, `readOnlyReason`), `SyncWarning`, and `LogBuffer` redacting `REDACTED_KEYS` (including `displayName`, `deviceName`, credentials, and tokens).

### `history/` — Authorship, Collation & Revert
- `history.service.ts`, `history-collator.ts`, `author-resolver.ts`, `history-types.ts`, `history-utils.ts`, `device-names.ts`: Extracts per-note commit history, identifies genesis commits as `"Initial content"`, resolves main and progressive-wave bridge peers via `createAuthorResolver` to `displayName (deviceName)` (preserving `"removed"` and `"external edit"` tags), deduplicates/colors collated sessions by `personId`, and supports forward-change revert.

### `members/` — Membership Log, Vault Crypto & Lifecycle
- See [./members/README.md](./members/README.md) for the full contract (`log.ts`, `crypto.ts`, `service.ts` behind `core.members`).

### `testing/` — Deterministic Doubles
- `in-memory-object-store.ts`, `in-memory-local-store.ts`, `memory-disk.ts`: In-memory port implementations with fault hooks (`simulateHide`, `simulateRestore`, `simulateOverwrite`, `rogue()`, `plaintextScan`) used by unit, simulation, and smoke tests.

## Verification
- `npm run lint` (enforces zero-`obsidian` boundary), `npm test`, and `npm run test:smoke`.
