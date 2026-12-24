# Serverless Sync R1 Tasks

*   **Design Doc:** [serverless-sync-r1.md](../docs/designs/serverless-sync-r1.md)
*   **Scope:** Release R1 (Milestones M0–M3: Bucket sync and correct merges for one person's devices)
*   **Global Invariants:**
    *   **Nothing in R1 deletes bucket objects** (overwrites allowed under `mirror/` only).
    *   Every slice keeps `npm run build`, `npm run lint`, `npm test`, and `npm run test:smoke` green.
    *   `src/core/**` must have zero `obsidian`, `svelte`, `src/adapters/**`, `src/ui/**`, `src/utils/logger.ts`, or `src/settings*.ts` imports.

## Slice Overview

| Slice | Milestone | Status | Title | Type | Blocked By |
|---|---|---|---|---|---|
| [Slice 1](#slice-1-m0-upgrade-tooling-enforce-core-boundary-and-pass-node-envelope-smoke-test) | M0 | Done | Upgrade tooling, enforce core boundary, and pass Node envelope smoke test | AFK | None |
| [Slice 2](#slice-2-m0-simulation-harness-with-fault-injection-and-redacted-diagnostics-log-buffer) | M0 | Todo | Simulation harness with fault injection and redacted diagnostics log buffer | AFK | Slice 1 |
| [Slice 3](#slice-3-m1-deterministic-doc-ids-genesis-content-vault-model-note-store-and-pure-tree-view) | M1 | Done | Deterministic doc IDs, genesis content, vault model, note store, and pure tree view | AFK | Slice 1 |
| [Slice 4](#slice-4-m1-disk-bridge-with-3-way-merge-read-only-placeholders-and-exact-hash-rename-detection) | M1 | Done | Disk bridge with 3-way merge, read-only placeholders, and exact-hash rename detection | AFK | Slice 3 |
| [Slice 5](#slice-5-m1-multi-device-merge-property-tests-in-simulation-harness) | M1 | Done | Multi-device merge property tests in simulation harness | AFK | Slice 2, Slice 4 |
| [Slice 6](#slice-6-m2-core-bucket-sync-engine-identity-outbox-uploader-verifier-poller-synccore) | M2 | Todo | Core bucket sync engine (identity, outbox, uploader, verifier, poller, `SyncCore`) | AFK | Slice 5 |
| [Slice 7](#slice-7-m2-s3-objectstore-and-localsecurestore-adapters) | M2 | Todo | S3 ObjectStore and LocalSecureStore adapters | AFK | Slice 1 |
| [Slice 8](#slice-8-m2-core-history-service-and-collator-on-the-new-vaultnote-model) | M2 | Todo | Core history service and collator on the new vault/note model | AFK | Slice 3 |
| [Slice 9](#slice-9-m2-obsidian-adapters-settingsqrsidebar-ui-and-atomic-cutover-from-legacy-engine) | M2 | Todo | Obsidian adapters, settings/QR/sidebar UI, and atomic cutover from legacy engine | AFK | Slice 6, Slice 7, Slice 8 |
| [Slice 10](#slice-10-m3-cumulative-manifests-sequential-compaction-and-mirror-projection) | M3 | Todo | Cumulative manifests, sequential compaction, and `mirror/` projection | AFK | Slice 6 |
| [Slice 11](#slice-11-m3-on-demand-content-fetcher-keep-full-copy-free-up-space-and-catch-up-simulation) | M3 | Todo | On-demand content fetcher, `Keep full copy`, `Free up space`, and catch-up simulation | AFK | Slice 9, Slice 10 |
| [Slice 12](#slice-12-r1-exit-documentation-directory-contracts-020-version-bump-and--85-core-coverage-gate) | R1 Exit | Todo | Documentation, directory contracts, `0.2.0` version bump, and ≥ 85% core coverage gate | AFK | Slice 11 |
| [Slice 13](#slice-13-r1-exit-manual-e2e-verification-on-desktop--iphone-with-backblaze-b2) | R1 Exit | Todo | Manual E2E verification on desktop + iPhone with Backblaze B2 | HITL | Slice 12 |

---

## Slice 1: M0: Upgrade tooling, enforce core boundary, and pass Node envelope smoke test
Status: Done
Type: AFK
Design backlinks: [§7 Bucket format and envelope](../docs/designs/serverless-sync-r1.md#L274-L296), [§11 Core boundary](../docs/designs/serverless-sync-r1.md#L341-L345), [Detailed Plan Items 1–7, 9, 14, 15](../docs/designs/serverless-sync-r1.md#L552-L718)

### What to build
Stand up the Node-runnable core foundation, upgrade dependencies/lint/CI, define all core port interfaces, implement the signed bucket envelope + key builders + in-memory `ObjectStore`, and verify the boundary end-to-end with a plain-Node smoke test (no `obsidian` mock) while keeping legacy builds and tests green.

- **`package.json` (Modify — Item 1):**
  - Upgrade `loro-crdt` from `^1.4.3` to `^1.21.1` and regenerate `package-lock.json`. Verify `subscribeLocalUpdates`, `forkAt`, `setNextCommitMessage`, `export({ mode: 'snapshot' | 'updates-in-range' })`, and `importBatch` signatures in `loro_wasm.d.ts`.
  - Upgrade `@typescript-eslint/parser` and `@typescript-eslint/eslint-plugin` from `5.29.0` to `^8.x` (compatible with `typescript@^5.9.3` and `eslint@^8.57.1`).
  - Add dependencies `@noble/curves` (use `@noble/curves/ed25519` subpath) and `@noble/hashes` (sha256); add devDependency `fast-check`.
  - Add scripts `"lint:core": "eslint src/core --max-warnings 0"` and `"test:smoke": "node scripts/core-smoke.mjs"`, and update `"lint"` to `eslint "src/**/*.ts"`.
  - Do **not** remove `mqtt`, `trystero`, `@trystero-p2p/firebase`, `ws`, `@types/ws`, or `@codemirror/{state,view}` yet (deferred to Slice 9).
- **`esbuild.config.mjs` (Modify — Item 2):**
  - Verify and update `loroOptimizedBase64Plugin` (literal substring patches against `node_modules/loro-crdt/base64/index.js`) so `npm run build` cleanly bundles `loro-crdt@^1.21.1`.
- **`.eslintrc.cjs` (Create — Item 3):**
  - Configure `@typescript-eslint` parser and recommended rules. Ignore `archive/**` and (during M0–M1) legacy `src/core/{engine,interfaces,reconciler}/**`.
  - Apply `no-restricted-imports` banning `obsidian`, `svelte`, `svelte/*`, `**/adapters/**`, `**/ui/**`, `**/utils/logger`, `**/settings`, `**/settings-types`, `**/main` to `src/core/{ports.ts,index.ts,sync-core.ts,model/**,bridge/**,sync/**,history/**,testing/**}`.
- **`.github/workflows/ci.yml` (Modify — Item 4):**
  - Run on pushes and PRs to `main` and `develop-rearch`: `npm run lint`, `npm run build`, `npm test`, `npm run test:smoke`.
- **`jest.config.js` (Modify — Item 5):**
  - Raise `testTimeout` to `20000`; add `testPathIgnorePatterns: ['/archive/']`; update `transformIgnorePatterns` to transform ESM `@noble/*` alongside `@trystero-p2p|trystero`. Keep `moduleNameMapper` for `obsidian`.
- **`src/core/ports.ts` (Create — Item 6):**
  - Define `StoreName` (`'notes' | 'bases' | 'outbox' | 'meta' | 'logs'`), `ObjectStoreError`, `BucketMetadata`, `ObjectStore` (no `delete` method in R1), `LocalStore`, `DiskPort`, `SecureStore`, `PlatformEnv`, `EditorPort`, `Clock`, `Random`, and `Logger` exactly per [Item 6](../docs/designs/serverless-sync-r1.md#L584-L666).
- **`src/core/testing/in-memory-object-store.ts` (Create — Item 7):**
  - Map-backed `ObjectStore` with lexicographic `list`, `startAfter`, `delimiter`, `ifNoneMatch`, and `getBucketMetadata()`, plus fault hooks: `failNext(op, n)`, `delayVisibility(ms)`, `setDuplicateListResults(enabled)`, `setReorderListResults(seed)`.
- **`src/core/sync/envelope.ts` (Create — Item 9):**
  - Wire format: `magic "OP2P" (4 B) | u8 envelopeVersion = 1 | u32 BE headerLen | header (msgpack) | payload | u32 BE sigLen | Ed25519 signature (64 B)` where signature covers `magic..payload`.
  - `EnvelopeHeader` with `kind: 'batch' | 'snapshot' | 'manifest'`, `formatVersion: 1`, `minReaderVersion: 1`, `pluginVersion`, `loroVersion`, `encrypted: false`, `vaultId`, `deviceId`, `publicKey`, `seq?`, `createdAt`, `parts?: Array<{ docId, offset, length }>`.
  - `encodeEnvelope`, `decodeEnvelope`, `verifyEnvelope` (checks `deviceId === base32(sha256(publicKey)).slice(0, 16)` in RFC 4648 lowercase unpadded Base32 `a-z2-7` and Ed25519 signature), constants `FORMAT_VERSION = 1`, `MIN_READER_VERSION = 1`, `VAULT_DOC_ID = 'vault'`.
  - Key builders/parsers: `updateKey(vaultId, deviceId, seq)`, `snapshotKey`, `manifestKey`, `blobKey`, `mirrorKey`, `vaultJsonKey`, `pad12(n)`, `parseSeq(key)`.
- **`src/core/index.ts`, `tests/smoke/core-smoke.ts`, `scripts/core-smoke.mjs` (Create — Item 14):**
  - Export M0 core modules from `src/core/index.ts`.
  - `core-smoke.ts` encodes and verifies a signed envelope through `InMemoryObjectStore`.
  - `scripts/core-smoke.mjs` bundles `core-smoke.ts` via esbuild (`platform: 'node'`, only `loro-crdt` external, no `obsidian` alias) and executes it in plain `node`.
- **`tests/core/envelope.test.ts` (Create — Item 15):**
  - Round-trip encode/decode/verify; tampered payload fails; mismatched `deviceId`/`publicKey` fails; `minReaderVersion > FORMAT_VERSION` returns `unsupported`.

### Acceptance criteria
- [x] `loro-crdt@^1.21.1` builds cleanly with `npm run build` and all existing legacy tests pass (`npm test`).
- [x] `npm run lint` and `npm run lint:core` pass with zero errors/warnings on the new core paths.
- [x] `npm run test:smoke` bundles and runs `core-smoke.ts` in plain Node without any `obsidian` mock, failing if any core module imports `obsidian`.
- [x] `tests/core/envelope.test.ts` passes all round-trip, tamper, deviceId-mismatch, and `minReaderVersion` cases.
- [x] `ObjectStore` port has no `delete` method.

### User Stories Covered
- **G9 (Testable core):** Zero `obsidian` imports in `src/core`, enforced by ESLint and a plain-Node CI smoke test.
- **D3 (Self-proving device IDs):** Envelope verification binds `deviceId` to `base32(sha256(publicKey))[0..16]` and Ed25519 signature.

### Blocked by
- None — can start immediately.

---

## Slice 2: M0: Simulation harness with fault injection and redacted diagnostics log buffer
Status: Todo
Type: AFK
Design backlinks: [§10 Diagnostics and status](../docs/designs/serverless-sync-r1.md#L334-L340), [§12 Simulation harness](../docs/designs/serverless-sync-r1.md#L347-L350), [Detailed Plan Items 8, 10–13](../docs/designs/serverless-sync-r1.md#L673-L708)

### What to build
Build the remaining in-memory test doubles, the core diagnostics log buffer & backup status observable, and the seeded multi-device simulation harness with fault injection, passing the M0 exit test.

- **`src/core/testing/in-memory-local-store.ts` & `src/core/testing/memory-disk.ts` (Create — Item 8):**
  - Map-backed `LocalStore` supporting all 5 stores (`notes`, `bases`, `outbox`, `meta`, `logs`) including `deleteMany`, `keys`, and `entries`.
  - Map-backed `DiskPort` supporting `simulateExternalEdit(path, bytes)` and `simulateExternalRename(from, to)` bypassing the watcher.
- **`src/core/sync/diagnostics.ts` (Create — Item 10):**
  - `LogBuffer`: 5,000-entry in-memory ring buffer `{ t, level, msg, data }`, `startFlush(localStore)` flushing every 30 s to `LocalStore('logs')`, and `export(redact)` returning JSON with any `path`, `name`, or `text` field (traversed recursively) replaced by an 8-hex-character sha256 prefix.
  - `BackupStatus`: observable `{ lastConfirmedUploadAt, pending, oldestPendingAt, lastPollAt, lastError, readOnlyReason? }`.
- **`src/utils/logger.ts` (Modify — Item 11):**
  - Implement the core `Logger` port and expose `attachLogBuffer(buf: LogBuffer)` so every log call appends to the ring buffer while keeping console output gated by `enableDebugLogs`.
- **`tests/sim/harness.ts`, `tests/sim/scheduler.ts`, `tests/sim/sim-device.ts` (Create — Item 12):**
  - `SimDevice`: wraps a device instance (M0 stub that writes/reads signed envelope batches; replaced by M1 model in Slice 5 and `SyncCore` in Slice 6) with its own `InMemoryLocalStore` and `MemoryDisk` sharing one `InMemoryObjectStore`.
  - `Scheduler(seed)`: deterministic seeded interleaving of device actions and fault injection (dropped requests, reordered/duplicated list results, delayed object visibility).
  - `harness.converge()`: polls until no device changes for 3 consecutive rounds, then asserts convergence.
- **`tests/sim/harness.test.ts` (Create — Item 13):**
  - M0 exit test: 3 devices perform random signed envelope writes with faults enabled; after convergence, all 3 devices hold the exact same set of verified batches.
  - Unit tests for `LogBuffer` ring eviction and recursive redaction of `path`/`name`/`text`.

### Acceptance criteria
- [ ] `tests/sim/harness.test.ts` passes: 3 simulated devices converge on identical verified batch sets under dropped, reordered, duplicated, and delayed `InMemoryObjectStore` faults.
- [ ] `LogBuffer.export(true)` recursively replaces `path`, `name`, and `text` fields with 8-hex sha256 prefixes and caps in-memory entries at 5,000.
- [ ] `src/utils/logger.ts` implements the core `Logger` port and forwards entries to an attached `LogBuffer`.
- [ ] `npm run build`, `npm run lint`, `npm test`, and `npm run test:smoke` all pass.

### User Stories Covered
- **G8 (Visible failures & redacted diagnostics):** Local ring-buffer logging with redaction and `BackupStatus` observable.
- **G9 (Testable core & simulation harness):** Deterministic 3+ device fault-injected harness in Node.

### Blocked by
- Blocked by [Slice 1](#slice-1-m0-upgrade-tooling-enforce-core-boundary-and-pass-node-envelope-smoke-test)

---

## Slice 3: M1: Deterministic doc IDs, genesis content, vault model, note store, and pure tree view
Status: Done
Type: AFK
Design backlinks: [§2 Vault model](../docs/designs/serverless-sync-r1.md#L175-L195), [§3 Tree view](../docs/designs/serverless-sync-r1.md#L196-L211), [Detailed Plan Items 16–20, 23](../docs/designs/serverless-sync-r1.md#L719-L770)

### What to build
Implement the new CRDT vault/note model and pure tree-view projection that eliminate conflict files and CRDT repair loops (rules A1–A4), verified by unit tests.

- **`src/core/model/doc-id.ts` (Create — Item 16):**
  - `docIdFor(vaultId, path, registry) → string`: `base32(sha256(utf8(vaultId) ‖ 0x00 ‖ utf8(lowercase(NFC(path))) ‖ 0x00 ‖ utf8(String(n))))[0..26]` (RFC 4648 lowercase unpadded Base32), incrementing `n` while candidate `docId` exists anywhere in `registry` (live or deleted).
- **`src/core/model/genesis.ts` (Create — Item 17):**
  - `genesisUpdate(docId, text) → { peer: bigint, bytes }`: inserts initial text in a fresh `LoroDoc` with big-endian `peer = u64(sha256(utf8("genesis") ‖ 0x00 ‖ utf8(docId) ‖ 0x00 ‖ utf8(text)))` and `setRecordTimestamp(false)` so identical initial content dedupes and different content orders identically on every device.
- **`src/core/model/vault-model.ts` (Create — Item 18):**
  - Owns the vault `LoroDoc` (`VAULT_DOC_ID = 'vault'`) with `tree` (`LoroTree`, node data `{ name, docId?, kind: 'file' | 'folder', createdLamport, createdPeer, deleted?: boolean }`) and `registry` (`LoroMap<docId, LoroMap>` storing `{ kind: 'md' | 'binary', blobHash?, size?, createdLamport, deleted: LoroMap<deviceId, { lamport, seenEdits }>, lastEdit: LoroMap<deviceId, number> }`).
  - API: `createFile`, `createFolder`, `move`, `softDelete(docId, deviceId)`, `softDeleteFolder(nodeId)`, `incrementLastEdit(docId, deviceId)`, `setBlob(docId, hash, size)`, `export`/`import`, `subscribeLocalUpdates`. Never calls `tree.delete` or removes `registry` entries.
- **`src/core/model/note-store.ts` (Create — Item 19):**
  - Loads/saves note `LoroDoc`s (`LoroText` named `text`) from `LocalStore('notes')` with an internal dependency-free O(1) `Map`-based LRU (`maxLruNoteDocs`, default 20 mobile / 50 desktop) and 2 s debounced save.
  - Sets each doc's peer ID to `mainPeer`, subscribes to local updates forwarding `{ docId, bytes }` to the outbox callback (without mutating `vaultDoc.lastEdit` per keystroke), and provides `drop(docId)` for `Free up space`.
- **`src/core/model/tree-view.ts` (Create — Item 20):**
  - Pure `computeView(vault, fetched: Set<docId>, previousView?) → { entries: Map<diskPath, ViewEntry>, notices: Notice[] }` (never writes to `vaultDoc`):
    1. A3 visibility: visible if `deleted` is empty or any `deviceId` has `lastEdit[d] > max(seenEdits[d] ?? 0)` across all `deleted` entries; emits restore notice only on transition from deleted/absent in `previousView`.
    2. A2 global same-`docId` collapse across the entire tree (even across different folders), picking canonical parent/name by lowest `(createdLamport, createdPeer)`; emits `"Merged: created on 2 devices."` on 1 → ≥2 node transition.
    3. A4 case-folded NFC name collisions under the same parent: lowest `(createdLamport, createdPeer)` keeps original name; others receive view-only `Name (2).ext`, `Name (3).ext`.
    4. Folders visible if containing a visible entry or explicitly created without `deleted: true`.
- **Unit tests (Create — Item 23):**
  - `tests/core/doc-id.test.ts` (case/NFC normalization, `n = 1` after delete/rename-away).
  - `tests/core/genesis.test.ts` (identical content dedupes; different content produces identical order regardless of import order).
  - `tests/core/tree-view.test.ts` (A3 restore including concurrent double-delete & binary replace, A4 suffixes with case/NFC variants, global A2 collapse across moves, transition-only notices, purity asserting vault doc version vector is unchanged).

### Acceptance criteria
- [x] `computeView` is strictly pure: vault doc version vector is identical before and after every call (A1).
- [x] Same-path offline creates derive identical `docId` and dedupe/order genesis content identically (A2).
- [x] Edit beats delete (including concurrent double-delete and binary replace) and emits restore/merge notices only on state transitions, never on initial load (A3).
- [x] Distinct notes colliding at a case-folded NFC path render deterministic view-only `Name (2).ext` suffixes without mutating the CRDT (A4).
- [x] `tests/core/{doc-id,genesis,tree-view}.test.ts` pass, and `npm run build`, `npm run lint`, `npm test`, `npm run test:smoke` are green.

### User Stories Covered
- **G3 (No conflict files):** Rules A1, A2, A3, A4.
- **CUJ 3 (Same daily note created offline on both devices)** — model & view layer.
- **CUJ 7 (Delete on one device, edit on the other)** — model & view layer.

### Blocked by
- Blocked by [Slice 1](#slice-1-m0-upgrade-tooling-enforce-core-boundary-and-pass-node-envelope-smoke-test)

---

## Slice 4: M1: Disk bridge with 3-way merge, read-only placeholders, and exact-hash rename detection
Status: Done
Type: AFK
Design backlinks: [§4 Disk bridge](../docs/designs/serverless-sync-r1.md#L212-L249), [Detailed Plan Items 21–23](../docs/designs/serverless-sync-r1.md#L746-L770)

### What to build
Implement the core disk bridge that mediates all reads/writes between the CRDT view and `DiskPort`, performing 3-way merges against stored bases (`forkAt(base.frontier)`), enforcing strictly read-only deterministic placeholders, and detecting external renames by unique exact content hash (A5).

- **`src/core/bridge/disk-bridge.ts` (Create — Item 21):**
  - Base record in `LocalStore('bases')`: `{ path, docId, kind, hash, frontier?, placeholder: boolean }`.
  - Placeholder helpers: `notePlaceholder(docId)` (`---\np2p-sync: placeholder\np2p-doc: <docId>\n---\nNot downloaded yet. Open this note while online to fetch it.`), `attachmentPlaceholder()` (`Uint8Array(0)`), `placeholderHash(docId, kind)`, `isPlaceholderFrontmatter(bytes)`.
  - Rename detector: `detectRenames(disappeared: Base[], appeared: { path, hash }[]) → { renames, deletes, creates }` — rename **only** for a unique exact hash match (A5); ambiguous/zero matches become soft-delete + create.
  - CRDT → disk: `applyView(diff)` writes fetched content or deterministic placeholders, updates `bases`, and calls `EditorPort.ignoreNext(path)`. Never overwrites a placeholder on disk whose bytes were modified by the user.
  - Disk → CRDT: `onDiskChange(path)`, `onDiskBatch(events)`, `startupScan()`:
    - Skip if file hash equals `base.hash`.
    - Strict read-only placeholders (G4): if `base.placeholder` is true, do not read/merge/upload and emit notice `"<name> was not downloaded yet; edits to placeholders are not synced."`; if a new `.md` file has no base and matches `isPlaceholderFrontmatter`, ignore it.
    - 3-way merge: if `doc.frontier === base.frontier`, apply disk text directly; otherwise `forkAt(base.frontier)`, reusing `mainPeer` if `fork.version().get(mainPeer) === doc.version().get(mainPeer)` else assigning a fresh random bridge peer, apply update to fork, export ops, and import into main doc.
    - Tag commit message `"external edit"` when `EditorPort.isEditorOpen(path)` is false (or during `startupScan`).
    - For new/updated binaries, stage `{ blobHash, blobBytes }` with the vault-doc outbox entry alongside `setBlob`.
- **`src/core/bridge/vault-filter.ts` (Copy & Modify — Item 22):**
  - Copy from `src/core/reconciler/vault-filter.ts` (leaving the legacy copy intact until Slice 9) and add exclusion for `p2p-diagnostics-*.json`.
- **`tests/core/disk-bridge.test.ts` (Create — Item 23):**
  - External edit after remote import preserves both edits (regression for `vault-reconciler.service.ts` overwrite bug) and tags commit `"external edit"`.
  - A5 rename detection: unique hash match → rename preserving `docId`; duplicate hash match → delete + create; modified-and-moved → delete + create; delete only; create only.
  - Placeholders: never read into CRDT or uploaded; modified placeholder ignored with notice and user bytes preserved on fetch; copied placeholder frontmatter ignored; real zero-byte attachment with `placeholder: false` handled properly.

### Acceptance criteria
- [x] Offline/external disk edits to fetched notes merge via `forkAt(base.frontier)` without reverting concurrent remote changes and are tagged `"external edit"`.
- [x] Placeholders (note and zero-byte attachment) are never read into the CRDT, never uploaded, and never clobber modified on-disk bytes.
- [x] External renames preserve `docId` and history iff a single disappeared base matches a single appeared file by exact sha256 hash (A5).
- [x] `tests/core/disk-bridge.test.ts` passes, and `npm run build`, `npm run lint`, `npm test`, `npm run test:smoke` are green.

### User Stories Covered
- **G4 (Disk edits merge, never revert):** 3-way merge against stored base frontier + strictly read-only placeholders.
- **A5 (Exact-hash external rename detection)** & **D4 (Deterministic placeholders)**.
- **CUJ 4 (Agent edits while Obsidian is closed)** — core disk bridge layer.

### Blocked by
- Blocked by [Slice 3](#slice-3-m1-deterministic-doc-ids-genesis-content-vault-model-note-store-and-pure-tree-view)

---

## Slice 5: M1: Multi-device merge property tests in simulation harness
Status: Done
Type: AFK
Design backlinks: [§12 Simulation harness](../docs/designs/serverless-sync-r1.md#L347-L350), [Detailed Plan Item 23](../docs/designs/serverless-sync-r1.md#L761-L770), [Verification Plan](../docs/designs/serverless-sync-r1.md#L938-L945)

### What to build
Integrate the M1 core stack (`VaultModel`, `NoteStore`, `TreeView`, `DiskBridge`) into the simulation harness and prove convergence and data-preservation invariants under randomized concurrent workloads using `fast-check`.

- **`tests/sim/sim-device.ts` & `tests/sim/harness.ts` (Modify):**
  - Wire `VaultModel`, `NoteStore`, `TreeView`, and `DiskBridge` into `SimDevice` with direct raw Loro update exchange (no bucket layer yet).
  - Add convergence assertions: identical view maps, identical fetched-note content hashes, zero paths matching `(Conflict`, and no lost inserted text across all devices.
- **`tests/sim/merge-properties.test.ts` (Create — Item 23):**
  - `fast-check` property suite (≥ 200 runs per property in CI + fixed regression seed list) generating random sequences of creates, edits, renames, deletes, external disk edits (`simulateExternalEdit`), and external renames (`simulateExternalRename`) across 3 devices.
  - Explicit deterministic scenario tests for **CUJ 3** (same daily note created offline on 2 devices, both identical and differing templates, verifying merge notice and single file), **CUJ 4** (external edit while closed + concurrent remote edit), and **CUJ 7** (delete on one device vs offline edit on another, verifying restore + notice).

### Acceptance criteria
- [x] `tests/sim/merge-properties.test.ts` runs ≥ 200 `fast-check` iterations per property plus fixed regression seeds with zero failures.
- [x] After quiescence, all 3 simulated devices have identical view hashes and fetched-note content hashes, zero `(Conflict` paths, and zero lost inserted text.
- [x] Explicit CUJ 3, CUJ 4, and CUJ 7 simulation tests pass.
- [x] `npm run build`, `npm run lint`, `npm test`, and `npm run test:smoke` all pass.

### User Stories Covered
- **G3 (No conflict files), G4 (Disk edits merge), G9 (Simulation harness)**.
- **CUJ 3, CUJ 4, CUJ 7** verified end-to-end in core simulation.

### Blocked by
- Blocked by [Slice 2](#slice-2-m0-simulation-harness-with-fault-injection-and-redacted-diagnostics-log-buffer), [Slice 4](#slice-4-m1-disk-bridge-with-3-way-merge-read-only-placeholders-and-exact-hash-rename-detection)

---

## Slice 6: M2: Core bucket sync engine (identity, outbox, uploader, verifier, poller, `SyncCore`)
Status: Todo
Type: AFK
Design backlinks: [§5 Device identity](../docs/designs/serverless-sync-r1.md#L250-L259), [§7 Bucket format](../docs/designs/serverless-sync-r1.md#L274-L296), [§8 Durable layer](../docs/designs/serverless-sync-r1.md#L297-L329), [§9 Outbox](../docs/designs/serverless-sync-r1.md#L330-L333), [Detailed Plan Items 24, 26–30, 39](../docs/designs/serverless-sync-r1.md#L771-L874)

### What to build
Build the complete Node-runnable durable bucket sync engine (`SyncCore`) with self-proving device identity, crash-safe outbox, create-only uploader, verifier, and poller with inverted batch indexing, and prove multi-device convergence under network faults and mid-edit crashes.

- **`src/core/sync/device-identity.ts` (Create — Item 24):**
  - `loadOrCreate(secureStore, vaultId) → { deviceId, publicKey, sign(bytes), mainPeer }` using `@noble/curves/ed25519`.
  - `deviceId = base32(sha256(publicKey))[0..16]`, `mainPeer = u64(sha256("main" ‖ 0x00 ‖ publicKey))` (big-endian). No `rotate()` or `secretKey` in R1.
- **`src/core/sync/outbox.ts` (Create — Item 26):**
  - Persisted in `LocalStore('outbox')`: `{ id, docId, bytes, blobHash?, blobBytes?, createdAt }`.
  - API: `append(...)` (awaits persistence), `peekAll()`, `remove(ids)`, `hasPending(docId)`, `count()`, `oldestAt()`.
- **`src/core/sync/uploader.ts` (Create — Item 27):**
  - Cadence: 10 s after last edit, ≤ 60 s during continuous typing, immediate flush on `onAppBackground()` and on startup when outbox is non-empty.
  - Right before packing a batch: increments `vaultModel.incrementLastEdit(docId, deviceId)` once per modified doc in the batch (coalescing the vault-doc update into the same batch); uploads staged binary blobs (`blobs/<hash>`, create-only, skip if `head` is true).
  - Packs all pending outbox entries into one signed batch envelope (`parts` flat array sorted by `docId`), `nextSeq = max(localHighWater, startupListedHighestSeq) + 1`.
  - Create-only `put(..., { ifNoneMatch: true })`: on `501`/`400` rejecting `If-None-Match`, caches `conditionalPut: false` in `LocalStore('meta')` and falls back to `head` + `put`; on `'exists'` (`412`), relists own prefix and retries. Deletes outbox entries only after confirmed `PUT`; updates `BackupStatus`.
- **`src/core/sync/verifier.ts` (Create — Item 28):**
  - `verifyBatch(env) → 'ok' | 'unsupported' | { invalid: string }`: checks `minReaderVersion > FORMAT_VERSION` (`'unsupported'` → read-only mode + notice `"Update the plugin to keep syncing."`), `deviceId === base32(sha256(publicKey))[0..16]`, and Ed25519 signature. Invalid batches are skipped, logged, and surfaced via rate-limited notices (1/min/kind).
- **`src/core/sync/poller.ts` (Create — Item 29):**
  - Polls every `pollIntervalSeconds` (default 60 s) in foreground + `pollNow()` on launch/resume.
  - Prefix discovery (`list(updates/, { delimiter: '/' })`) on launch, resume, `pollNow()`, and every 15 min; skips own `deviceId` prefix.
  - Lists other devices with `startAfter` cursor in `LocalStore('meta')`, downloads, verifies, records `(deviceId, seq)` per touched `docId` into `LocalStore('meta', 'docBatches')` inverted index, imports vault-doc parts and parts for fetched notes (via `importBatch`), drops unfetched payloads (D7), and emits `remoteChanged`.
- **`src/core/sync-core.ts` & `src/core/index.ts` (Create / Update — Item 30):**
  - `createSyncCore({ ports, vaultId, settings }) → SyncCore` wiring model, view, bridge, outbox, uploader, poller, diagnostics (and explicit M2 stubs for `fetch`, `freeUpSpace`, `setKeepFullCopy`, `queue$` replaced in Slice 11).
  - Implements `createVault()` (generates 128-bit Base32 `vaultId`, writes `vault.json` create-only, scans disk, triggers initial upload), `checkBucket()` (read-only list/get/`vault.json`/metadata + cached `conditionalPut`), `exportDiagnostics()`, `start()`, `stop()`, `onAppBackground()`, `onAppForeground()`, `status$`, `notices$`, `remoteChanged$`.
  - `src/core/index.ts` re-exports only `createSyncCore`, `SyncCore`, `HistoryItem` (once Slice 8 lands), and port types.
- **Smoke & Unit & Sim Tests (Create / Update — Items 30, 39):**
  - Expand `tests/smoke/core-smoke.ts`: instantiate two `SyncCore`s on one `InMemoryObjectStore`, edit a note on one, flush & poll on the other, assert equal text in plain Node.
  - `tests/core/uploader.test.ts` (cadence, coalesced `lastEdit`, startup seq recovery after cleared local state, lazy `If-None-Match` fallback on `501`/`400`, `412` relist+retry, outbox removal only after confirmed `PUT`).
  - `tests/core/verifier.test.ts` (tampered batch, `deviceId` mismatch, unknown `minReaderVersion` → read-only mode).
  - `tests/core/poller.test.ts` (`startAfter` cursors, skips own prefix, 15-min discovery cadence, `docBatches` inverted index, drops unfetched payloads).
  - `tests/sim/bucket-sync.test.ts`: 3 `SyncCore` devices on `InMemoryObjectStore` with faults and crashes between outbox write and upload → convergence with zero data loss (CUJ 5).

### Acceptance criteria
- [ ] `npm run test:smoke` passes with two `SyncCore` instances syncing a note edit through `InMemoryObjectStore` in plain Node.
- [ ] `tests/core/{uploader,verifier,poller}.test.ts` and `tests/sim/bucket-sync.test.ts` (including crash-between-outbox-and-upload CUJ 5) all pass.
- [ ] Uploader never calls `delete` on `ObjectStore`, never re-uploads remote changes, and removes outbox entries only after confirmed `PUT`.
- [ ] Reader enters read-only mode when encountering `minReaderVersion > FORMAT_VERSION`.
- [ ] `npm run build`, `npm run lint`, and `npm test` remain green (legacy plugin untouched).

### User Stories Covered
- **G1 (Leaderless durable backup), G2 (Cross-device sync ≤ 130 s), G5 (Nothing lost on kill), G8 (Check bucket, diagnostics, rate-limited errors)**.
- **D3 (Self-proving device IDs), D7 (Inverted batch index, drop unfetched payloads), D12 (2-min latency target)**.
- **CUJ 1** (core `createVault` & `checkBucket`) & **CUJ 5 (Phone killed mid-edit)**.

### Blocked by
- Blocked by [Slice 5](#slice-5-m1-multi-device-merge-property-tests-in-simulation-harness)

---

## Slice 7: M2: S3 ObjectStore and LocalSecureStore adapters
Status: Todo
Type: AFK
Design backlinks: [§5 Device identity](../docs/designs/serverless-sync-r1.md#L250-L259), [§7 Bucket format](../docs/designs/serverless-sync-r1.md#L274-L296), [Detailed Plan Items 25, 31, 39](../docs/designs/serverless-sync-r1.md#L778-L874)

### What to build
Implement the two new standalone platform adapters (`S3ObjectStore` over `ObsidianHttpHandler` and `LocalSecureStore` over `app.loadLocalStorage`/`app.saveLocalStorage`) along with Obsidian test mock updates and adapter unit tests.

- **`src/adapters/storage/s3-object-store.ts` (Create — Item 31):**
  - Implements `ObjectStore` using `@aws-sdk/client-s3` with `forcePathStyle: true` and `ObsidianHttpHandler` (`requestUrl`).
  - Supports `PutObject` (with `IfNoneMatch: '*'` when `ifNoneMatch: true`, returning `'exists'` on HTTP 412), `GetObject` (returning `null` on 404), `ListObjectsV2` (with `StartAfter`, `Delimiter`, `MaxKeys`), `HeadObject`, and `getBucketMetadata()` (`GetBucketVersioning` + `GetBucketLifecycleConfiguration`, returning `'unknown'` on permission/unsupported errors).
  - Maps HTTP/network failures to `ObjectStoreError(op, status, message)`. Never writes `.probe` objects and has no `delete` method.
- **`src/adapters/obsidian/local-secure-store.ts` (Create — Item 25):**
  - Implements `SecureStore` via `app.loadLocalStorage` / `app.saveLocalStorage` scoped by key `p2p-device-key-<vaultId>`.
- **`tests/__mocks__/obsidian.ts` (Modify — Removals table):**
  - Add mocks for `loadLocalStorage`/`saveLocalStorage`, `metadataCache.getFileCache`, `requestUrl`, and `vault.adapter`.
- **`tests/adapters/s3-object-store.test.ts` (Create — Item 39):**
  - Verifies request shapes (`forcePathStyle`, `IfNoneMatch`, `StartAfter`, `Delimiter`), 412 → `'exists'`, 404 → `null`, `ObjectStoreError` mapping, and `getBucketMetadata()` pass/fail/unknown handling against a mocked `ObsidianHttpHandler`.

### Acceptance criteria
- [ ] `tests/adapters/s3-object-store.test.ts` passes all S3 request-shape, status-mapping, and metadata tests.
- [ ] `S3ObjectStore` writes no `.probe` objects and exposes no `delete` method.
- [ ] `LocalSecureStore` stores device keys in Obsidian localStorage (never in the vault folder or `data.json`).
- [ ] `npm run build`, `npm run lint`, `npm test`, and `npm run test:smoke` all pass.

### User Stories Covered
- **G1 (S3-compatible bucket backend)**, **G8 (Check bucket metadata & HTTP status reporting)**, **D3 (Device key stored outside vault folder)**.

### Blocked by
- Blocked by [Slice 1](#slice-1-m0-upgrade-tooling-enforce-core-boundary-and-pass-node-envelope-smoke-test)

---

## Slice 8: M2: Core history service and collator on the new vault/note model
Status: Todo
Type: AFK
Design backlinks: [§13 What R1 keeps](../docs/designs/serverless-sync-r1.md#L351-L359), [Detailed Plan Item 35](../docs/designs/serverless-sync-r1.md#L833-L844)

### What to build
Build the decoupled, Node-runnable `src/core/history/` modules on top of `VaultModel`, `NoteStore`, and the `Logger` port so history inspection, `"external edit"` tagging, and frontier-based revert work without `obsidian`, Svelte, or `PresenceService`.

- **`src/core/history/history-types.ts` (Create — Item 35):**
  - Extract `HistoryItem` and history types into core (removing the `ui/loroStore` Svelte dependency from core).
- **`src/core/history/history.service.ts` (Create — Item 35):**
  - Port `src/core/engine/history.service.ts` to depend only on `NoteStore`, `VaultModel`, and injected `Logger` port (no `../../utils/logger`, `LoroCore`, or `PresenceService`).
  - Format peer names using device ID short form; surface `"external edit"` commit messages from Loro commits; implement `revert(docId, frontier)` by applying `text.update(textAt(frontier))` as a new commit.
- **`src/core/history/history-collator.ts` & `src/core/history/history-utils.ts` (Create — Item 35):**
  - Copy/adapt from legacy `src/core/engine/history-collator.ts` and `src/utils/history-utils.ts` to use `history-types.ts` with zero forbidden imports. (Legacy files stay until Slice 9 cutover.)
- **`tests/core/history-collator.test.ts` (Create — Item 35):**
  - Port and expand `tests/history-collator.test.ts`, plus unit tests for `HistoryService` (`"external edit"` commit messages and `revert(docId, frontier)` creating a new commit).

### Acceptance criteria
- [ ] `src/core/history/**` passes `npm run lint:core` with zero forbidden imports (`obsidian`, `svelte`, `utils/logger`, `ui/**`).
- [ ] `HistoryService` surfaces `"external edit"` commit tags and `revert(docId, frontier)` applies a new commit restoring text at `frontier`.
- [ ] `tests/core/history-collator.test.ts` passes, and `npm run build`, `npm run lint`, `npm test`, `npm run test:smoke` are green.

### User Stories Covered
- **CUJ 4 (History marks agent edits as `"external edit"`)**, **D8 (History tab)**, **G9 (Core boundary)**.

### Blocked by
- Blocked by [Slice 3](#slice-3-m1-deterministic-doc-ids-genesis-content-vault-model-note-store-and-pure-tree-view)

---

## Slice 9: M2: Obsidian adapters, settings/QR/sidebar UI, and atomic cutover from legacy engine
Status: Todo
Type: AFK
Design backlinks: [§10 Diagnostics and status](../docs/designs/serverless-sync-r1.md#L334-L340), [§13 What R1 removes, archives, or keeps](../docs/designs/serverless-sync-r1.md#L351-L359), [Detailed Plan Items 32–38](../docs/designs/serverless-sync-r1.md#L813-L864), [Removals table](../docs/designs/serverless-sync-r1.md#L901-L924)

### What to build
Wire `SyncCore` into Obsidian via the remaining adapters, rewritten settings, link QR modals, status bar, commands, open hooks, and Sync/History sidebar views; archive live-layer reference code to `archive/live-layer/`; delete legacy P2P/leader/mailbox/conflict code & obsolete tests; and complete M2 build/lint/dependency cleanup.

- **Adapters (Modify / Create — Items 32–34):**
  - `src/adapters/storage/indexed-db.provider.ts`: implement `LocalStore` (`entries`, `deleteMany`), DB `p2p-sync-<vaultId>` v1, 5 stores (`notes`, `bases`, `outbox`, `meta`, `logs`).
  - `src/adapters/obsidian/obsidian-filesystem.ts`: implement `DiskPort` using `app.vault.adapter`, keeping `vault.process` for open markdown files.
  - `src/adapters/obsidian/obsidian-vault-watcher.ts`: emit debounced (300 ms) batches to `DiskBridge.onDiskBatch`, implement `EditorPort` (`ignoreNext`, `isEditorOpen`).
  - `src/adapters/obsidian/status-bar.ts`: renders `status$` (`"Backed up 40 s ago"`, `"3 changes not backed up"`, `"Read-only: update the plugin"`, `"Downloading 12 files"`), persistent warning if oldest outbox entry > 10 min while online; click opens Sync tab.
  - `src/adapters/obsidian/commands.ts`: `"Check bucket"`, `"Export diagnostics"` (writes `p2p-diagnostics-<timestamp>.json` in vault root), `"Sync now"`, `"Show link QR"`, `"Free up space for current file/folder"` (also file-menu), `"Fetch current file"`.
  - `src/adapters/obsidian/open-hooks.ts`: `workspace.on('file-open')` calls `core.fetch(path)` on placeholders and fetches unfetched embedded attachments from `metadataCache.getFileCache(file).embeds`; `document.visibilitychange` → `core.onAppBackground()` / `core.onAppForeground()`.
- **UI, Settings & Link QR (Modify / Create / Rename — Items 35–36):**
  - `src/ui/loroStore.ts`: remove network/peer state & `p2p-types`; import `CollatedSession` & re-export `HistoryItem` from `src/core/history/`; add `syncStatus` and `downloadQueue` stores.
  - Update `SidebarView.ts`, `SidebarTabs.svelte`, `SidebarContent.svelte`, `SyncView.svelte`, `HistoryView.svelte`, `HistoryViewAvatar.svelte`, `HistoryViewTwoLine.svelte`, `DiffView.svelte`, `HistoryDiffView.ts` (restore via `core.revert`); create `src/ui/components/sync/BackupStatus.svelte` and `DownloadQueue.svelte`.
  - `src/settings-types.ts` & `src/settings.ts`: clean R1 `P2PSettings` (`settingsVersion: 1`, `vaultId`, `deviceName`, `enableDebugLogs`, `debugLevel`, `maxSyncFileSize`, `maxLruNoteDocs`, `keepFullCopy: false`, `pollIntervalSeconds: 60`, S3 fields) and 3-section settings UI (**Bucket** with `"Check bucket"` & `"Create vault in this bucket"`, **This device**, **Diagnostics**).
  - Rename `src/ui/qr-modals.ts` → `src/ui/link-modals.ts`: `ShowLinkQrModal` (msgpack + base64url `{ v: 1, vaultId, s3* }` with plaintext warning `"Anyone who sees this code can read and change your vault."`) and `ScanLinkQrModal` (rejects `v !== 1`/missing fields, prompts before overwriting existing `vaultId`, writes settings, runs catch-up).
- **Composition & Entry (Modify — Item 37):**
  - `src/bootstrapper.ts`: construct all ports (including `PlatformEnv` via `navigator.onLine`/`navigator.connection`/`Platform.isDesktop` and `Logger` with `attachLogBuffer`), instantiate `createSyncCore` (wiring `HistoryService`), bind watcher/open-hooks/status-bar/commands/sidebar, call `core.start()`.
  - `src/main.ts`: remove `generateVaultId()`, cursor extension, QR flag, `p2p-full-reset`/`confirmReset()`, 4 legacy debug commands, 12 service proxy getters, 5 legacy transport/config methods, and 3 s history polling loop; refresh history on `notices$`/`remoteChanged$`; `onunload` → `core.onAppBackground()` then `core.stop()`.
- **Removals, Archiving & Build Cleanup (Item 38 + Removals table):**
  - Move all live-layer files and their 5 test files listed in the [Removals table](../docs/designs/serverless-sync-r1.md#L918-L921) into `archive/live-layer/` (and `archive/live-layer/tests/`).
  - Delete all legacy engine, reconciler, interface, storage, mailbox, UI, utility, and obsolete test files listed in the [Removals table](../docs/designs/serverless-sync-r1.md#L903-L922).
  - Remove `mqtt`, `trystero`, `@trystero-p2p/firebase`, `ws`, `@types/ws`, `@codemirror/{state,view}` from `package.json`; remove `aliasPlugin` from `esbuild.config.mjs`; widen `.eslintrc.cjs` `no-restricted-imports` override to `src/core/**`; remove `@trystero-p2p|trystero` from `jest.config.js` `transformIgnorePatterns`.

### Acceptance criteria
- [ ] `npm run build` (`tsc -noEmit` + esbuild production) succeeds cleanly with zero legacy P2P/MQTT/WebRTC/mailbox code compiled.
- [ ] `npm run lint` and `npm run lint:core` report zero violations with the import ban widened to all of `src/core/**`.
- [ ] `npm test` and `npm run test:smoke` pass with all archived files excluded from compilation and test runs.
- [ ] Settings UI renders Bucket, This device, and Diagnostics sections; Link QR displays the plaintext warning and validates `v === 1`.
- [ ] Status bar, commands (`Check bucket`, `Export diagnostics`, `Sync now`, `Show link QR`, `Free up space`, `Fetch current file`), and History/Sync sidebar tabs are wired to `SyncCore`.

### User Stories Covered
- **G8 (Status bar, notices, Check bucket, Export diagnostics)**.
- **D8 (History + rewritten Sync tab; Rooms/SyncHealth removed)**, **D9/D10 (Live layer & P2P file transfer archived uncompiled)**.
- **CUJ 1 (Set up first device)** & **CUJ 2 (Link QR setup)**.

### Blocked by
- Blocked by [Slice 6](#slice-6-m2-core-bucket-sync-engine-identity-outbox-uploader-verifier-poller-synccore), [Slice 7](#slice-7-m2-s3-objectstore-and-localsecurestore-adapters), [Slice 8](#slice-8-m2-core-history-service-and-collator-on-the-new-vaultnote-model)

---

## Slice 10: M3: Cumulative manifests, sequential compaction, and `mirror/` projection
Status: Todo
Type: AFK
Design backlinks: [§7 Bucket format](../docs/designs/serverless-sync-r1.md#L274-L296), [§8 Durable layer: catch-up, compaction, mirror](../docs/designs/serverless-sync-r1.md#L307-L329), [Detailed Plan Items 40, 42](../docs/designs/serverless-sync-r1.md#L875-L900)

### What to build
Implement cumulative manifest building/merging, fresh-device catch-up of the vault doc, memory-bounded sequential compaction, and the plain-markdown `mirror/` projection, wired into `SyncCore` and verified by unit tests.

- **`src/core/sync/compactor.ts` (Create — Item 40):**
  - Manifest helpers:
    - `buildCumulativeManifest(prevMerged, updatedDocs, polledBatchHeaders)`: carries forward all known doc entries from the previous merged manifest, updates snapshots for compacted docs, and advances `covered[deviceId]` on unchanged/unfetched docs whenever polled `header.parts` confirm no batch up to `seq` touched that doc. Always includes `VAULT_DOC_ID = 'vault'`.
    - `mergeManifests(list) → Map<docId, Entry[]>`: picks dominating `vv` entry per doc, or keeps all concurrent entries with per-device-`min` `covered` (missing device = `0`).
  - Catch-up helper: lists `snapshots/manifest/<deviceId>/` for every device → merges newest manifest per device → downloads vault doc snapshot(s) + vault doc tail batches → computes view → writes placeholders via `DiskBridge` (also handles cleared-IDB launch recovery per Risks table).
  - Compactor: runs when > 200 batches have accumulated since the newest vault-doc manifest entry or once per day, while foreground & `PlatformEnv.isWifiOrDesktop()`. Requires empty outbox for compacted docs; skips when read-only. Compacts docs sequentially one at a time (evicting each doc after snapshot export to bound mobile WASM RAM), writes `snapshots/docs/<docId>/<sha256>` create-only (skip if `exists`), and writes cumulative manifest `snapshots/manifest/<deviceId>/<n>` **last** with `ifNoneMatch` retry on `<n>`. Never deletes any bucket object.
  - Mirror writer: after a successful manifest write, plain `put mirror/<diskPath>` (overwrites allowed) for every compacted note whose text changed using the view's disk path, then `put mirror/_index.json` listing all live mirror paths. Never mirrors placeholders; does not delete stale mirror paths (D11).
- **Wire into `src/core/sync-core.ts`:**
  - Trigger catch-up on fresh start / cleared IDB and schedule compaction checks during foreground sync.
- **Unit tests (Create — Item 42):**
  - `tests/core/manifest.test.ts` (cumulative carry-forward, `covered` advancement on unchanged docs, concurrent merge with per-device `min` `covered`).
  - `tests/core/compactor.test.ts` (manifest written last, crash between snapshot and manifest leaves readers safe on old manifest, outbox-empty precondition, `<n>` retry on `'exists'`, read-only skip, zero deletes).
  - `tests/core/mirror-writer.test.ts` (mirror matches view paths, placeholders never mirrored, `_index.json` lists live paths).

### Acceptance criteria
- [ ] Compaction writes per-doc snapshots create-only, writes the cumulative manifest last, evicts each doc sequentially, and never deletes bucket objects.
- [ ] A crash between snapshot upload and manifest write leaves readers consistent on the prior manifest.
- [ ] `mirror/<diskPath>` and `mirror/_index.json` accurately reflect live compacted notes and never contain placeholder content.
- [ ] `tests/core/{manifest,compactor,mirror-writer}.test.ts` pass, and `npm run build`, `npm run lint`, `npm test`, `npm run test:smoke` are green.

### User Stories Covered
- **G6 (Fast catch-up from cumulative manifests)**, **G7 (Readable `mirror/` backup)**, **D11 (No stale mirror deletion; `_index.json` lists live paths)**.

### Blocked by
- Blocked by [Slice 6](#slice-6-m2-core-bucket-sync-engine-identity-outbox-uploader-verifier-poller-synccore)

---

## Slice 11: M3: On-demand content fetcher, `Keep full copy`, `Free up space`, and catch-up simulation
Status: Todo
Type: AFK
Design backlinks: [§6 Content on demand](../docs/designs/serverless-sync-r1.md#L260-L273), [Detailed Plan Items 41–42](../docs/designs/serverless-sync-r1.md#L886-L900)

### What to build
Implement on-demand note and attachment fetching, the foreground `Keep full copy` download queue, and outbox-guarded `Free up space`, replacing all M2 stubs in `SyncCore` and proving fresh-device catch-up end-to-end in the simulation harness.

- **`src/core/sync/content-fetcher.ts` (Create — Item 41):**
  - `fetch(docId)`: single-flight per `docId`; if offline, leaves placeholder intact and emits `"Connect to fetch."`. Reads merged manifest entry, downloads `snapshots/docs/<docId>/<hash>` (if present), determines tail batches via `LocalStore('meta', 'docBatches')` inverted index for polled devices (falling back to `covered[deviceId] ?? 0` for unindexed/new devices), imports parts for `docId`, prunes covered `docBatches` entries as manifests advance, marks fetched, and asks `DiskBridge` to replace the placeholder only if on-disk bytes still match the placeholder hash.
  - `fetchBlob(hash)`: downloads `blobs/<hash>` and replaces the zero-byte attachment placeholder via `DiskBridge`.
  - `Keep full copy` queue (D5): background foreground-only queue fetching all unfetched docs and blobs at concurrency 2, emitting progress on `queue$` for status bar and `DownloadQueue.svelte`.
  - `freeUpSpace(docIds)` (D6): for each `docId`, checks `!outbox.hasPending(docId)` — if pending, skips and lists skipped files; otherwise drops local doc from `LocalStore('notes')` and writes the deterministic placeholder.
- **Wire into `src/core/sync-core.ts` & verify Obsidian UI integration:**
  - Replace the M2 no-op stubs (`fetch`, `freeUpSpace`, `setKeepFullCopy`, `queue$`) with `ContentFetcher`.
  - Verify `open-hooks.ts` (`file-open` + embedded attachments), `commands.ts` (`Free up space`, `Fetch current file`), `status-bar.ts`, and `DownloadQueue.svelte` work end-to-end.
- **Unit & Simulation Tests (Create — Item 42):**
  - `tests/core/content-fetcher.test.ts`: snapshot + indexed tail fetch, `covered ?? 0` fallback for brand-new device, single-flight deduplication, offline `"Connect to fetch."`, `Free up space` refusal when outbox non-empty, placeholder written after safe eviction.
  - `tests/sim/catch-up.test.ts`: 3 devices edit/compact, then a fresh 4th device links → sees full file tree with placeholders without downloading note content → opens any note (and embedded attachment) on demand → converges to identical content as the other 3 devices (CUJ 2, CUJ 6).

### Acceptance criteria
- [ ] Fresh 4th device in `tests/sim/catch-up.test.ts` catches up to the full file tree with placeholders without downloading note snapshots/payloads, then fetches notes and blobs on demand to exact content parity (CUJ 2, CUJ 6).
- [ ] Opening an unfetched note offline keeps the placeholder, writes nothing to the bucket, and emits `"Connect to fetch."`.
- [ ] `Keep full copy` fetches all unfetched docs/blobs at concurrency 2 in the foreground with progress on `queue$`.
- [ ] `Free up space` skips any file with pending outbox entries and turns safe files back into placeholders.
- [ ] `tests/core/content-fetcher.test.ts` and `tests/sim/catch-up.test.ts` pass, and `npm run build`, `npm run lint`, `npm test`, `npm run test:smoke` are green.

### User Stories Covered
- **G6 (Fast setup of new device, content on demand)**.
- **D2 (On-demand fetch), D4 (Placeholders), D5 (`Keep full copy`), D6 (`Free up space`), D7 (Inverted batch index)**.
- **CUJ 2 (Link a phone and sync both ways)** & **CUJ 6 (Open a note that has not been fetched)**.

### Blocked by
- Blocked by [Slice 9](#slice-9-m2-obsidian-adapters-settingsqrsidebar-ui-and-atomic-cutover-from-legacy-engine), [Slice 10](#slice-10-m3-cumulative-manifests-sequential-compaction-and-mirror-projection)

---

## Slice 12: R1 Exit: Documentation, directory contracts, `0.2.0` version bump, and ≥ 85% core coverage gate
Status: Todo
Type: AFK
Design backlinks: [Documentation table](../docs/designs/serverless-sync-r1.md#L925-L937), [Verification Plan](../docs/designs/serverless-sync-r1.md#L938-L945)

### What to build
Bring all repository documentation, per-directory README contracts, version metadata, and test coverage into full alignment with R1.

- **Documentation updates ([Documentation table](../docs/designs/serverless-sync-r1.md#L925-L937)):**
  - `docs/designs/serverless-sync-design.md`: add link under status banner pointing to `serverless-sync-r1.md`.
  - `README.md`: replace legacy setup (secret key, MQTT, LAN) with bucket setup, link QR, `Keep full copy`, `Free up space`, and R1 limits (no live sync, plaintext bucket, internal milestone).
  - Update directory contracts to the 5-subdirectory core (`model/`, `bridge/`, `sync/`, `history/`, `testing/`): `src/README.md`, `src/core/README.md`, `src/adapters/README.md`, `src/adapters/storage/README.md`, `src/adapters/obsidian/README.md`, `src/ui/README.md`, `src/ui/components/README.md`, `src/ui/components/views/README.md`, `src/ui/views/README.md`, `src/ui/utils/README.md`, `src/utils/README.md`.
  - Delete obsolete directory contracts: `src/core/engine/README.md`, `src/core/interfaces/README.md`, `src/core/reconciler/README.md`, `src/adapters/network/README.md`, `src/ui/components/sidebar/README.md`.
  - Create `archive/live-layer/README.md` explaining what is archived, why, and that it is excluded from builds/tests.
  - `CHANGELOG.md`: add `0.2.0` R1 entry noting breaking change and no migration.
  - Bump version to `0.2.0` in `manifest.json`, `versions.json`, and `package.json`.
- **Coverage gate:**
  - Run `npx jest --coverage --collectCoverageFrom='src/core/**/*.ts' --collectCoverageFrom='!src/core/testing/**'` and fill any unit-test gaps to reach ≥ 85% line coverage.

### Acceptance criteria
- [ ] All documentation and directory README updates/deletions from the [Documentation table](../docs/designs/serverless-sync-r1.md#L925-L937) are complete.
- [ ] `manifest.json`, `versions.json`, and `package.json` are bumped to `0.2.0` with a matching `CHANGELOG.md` entry.
- [ ] Line coverage for `src/core/**` (excluding `src/core/testing/**`) is ≥ 85%.
- [ ] `npm run build`, `npm run lint`, `npm test`, and `npm run test:smoke` all pass.

### User Stories Covered
- **G9 (Testable core & coverage gate)** and R1 documentation/release readiness.

### Blocked by
- Blocked by [Slice 11](#slice-11-m3-on-demand-content-fetcher-keep-full-copy-free-up-space-and-catch-up-simulation)

---

## Slice 13: R1 Exit: Manual E2E verification on desktop + iPhone with Backblaze B2
Status: Todo
Type: HITL
Design backlinks: [Critical User Journeys](../docs/designs/serverless-sync-r1.md#L88-L131), [Manual E2E Verification Plan](../docs/designs/serverless-sync-r1.md#L946-L956)

### What to build
Execute the full 9-point real-device manual E2E verification on desktop Obsidian + iPhone Obsidian connected to a real Backblaze B2 bucket with versioning enabled, and record pass/fail evidence.

1. **CUJ 1–2:** Configure B2 bucket on desktop, run `"Check bucket"`, click `"Create vault in this bucket"`, link iPhone via QR, and verify full file tree appears on iPhone with placeholders within < 10 s.
2. **Bidirectional sync (G1, G2, D12):** Edit a fetched note on desktop and on iPhone; verify changes arrive on the other device within ≤ 120 s.
3. **Mid-edit kill (CUJ 5, G5):** Type a paragraph on iPhone, force-kill Obsidian before upload, relaunch, and verify the edit uploads from outbox and arrives on desktop.
4. **Offline same-path daily note (CUJ 3, A2, G3):** Take both devices offline, create `Daily/<date>.md` on both, reconnect, and verify both converge to one file containing both edits with no `(Conflict` file and show `"Merged: created on 2 devices."`.
5. **External edit while closed (CUJ 4, G4):** Close Obsidian on desktop, edit `Ideas.md` on iPhone, append a paragraph to `Ideas.md` on desktop disk externally, reopen desktop Obsidian, and verify both edits are present, History shows real timestamps with separate collated sessions (and `"Initial version"` for untimed genesis creates), and tags the append `"external edit"`.
6. **Delete vs offline edit (CUJ 7, A3):** Delete `Plan.md` on desktop while editing it offline on iPhone, reconnect, and verify `Plan.md` is restored on both devices with the phone's edit and restore notice.
7. **On-demand & `Free up space` (CUJ 6, D4, D6):** Run `"Free up space"` on a folder, verify freed files become placeholders on disk with a placeholder badge in the File Explorer, reopen a file while online, and verify a fetching spinner badge appears while full content (and embedded attachment) restores without data loss.
8. **Readable `mirror/` (G7, D11):** Trigger compaction (via `"Compact now"` command / Sync tab button or automatic threshold) and inspect `mirror/` and `mirror/_index.json` in the B2 web console to confirm plain `.md` files match live vault notes.
9. **Redacted diagnostics (G8):** Run `"Export diagnostics"` on iPhone and inspect `p2p-diagnostics-<timestamp>.json` to confirm no plaintext note text or file names appear.

### Acceptance criteria
- [ ] All 9 manual E2E scenarios pass on real desktop + iPhone against Backblaze B2.
- [ ] Any defects found during manual testing are logged as follow-up issues before closing R1.

### User Stories Covered
- **CUJ 1, CUJ 2, CUJ 3, CUJ 4, CUJ 5, CUJ 6, CUJ 7** and **G1–G8** end-to-end on real hardware.

### Blocked by
- Blocked by [Slice 12](#slice-12-r1-exit-documentation-directory-contracts-020-version-bump-and--85-core-coverage-gate)

---
