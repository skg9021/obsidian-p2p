# Obsidian Plugin P2P (Serverless Sync R1)

A serverless, leaderless synchronization plugin for [Obsidian](https://obsidian.md) built on [Loro CRDTs](https://loro.dev) and any S3-compatible bucket (Backblaze B2, Cloudflare R2, MinIO, AWS S3).

> [!WARNING]
> **R1 Internal Milestone Limits:**
> - **No live P2P sync:** R1 syncs durably through your S3-compatible bucket (typical cross-device latency ≤ 2 minutes). Live P2P transport is archived under `archive/live-layer/` for R3.
> - **Plaintext bucket storage:** Bucket objects are signed with per-device Ed25519 keys, not encrypted yet (client-side encryption lands in R2). Anyone with bucket credentials or a Link QR code can read and modify your vault.
> - **Breaking change from `0.1.x`:** No automatic migration from legacy `0.1.x` IndexedDB or MQTT/WebRTC/mailbox settings.

## Key Features

- **Leaderless Durable Backup:** Every device writes its own create-only signed batches (`updates/<deviceId>/<seq>`) to your S3-compatible bucket. Nothing in R1 deletes bucket objects.
- **Conflict-Free Merges:** Deterministic document IDs, genesis content deduplication, pure tree-view projection, and 3-way disk merges (`forkAt(base.frontier)`) eliminate conflict files and preserve offline/external edits.
- **Readable Plain-Markdown Mirror:** Periodic compaction writes cumulative snapshots plus a plain-markdown `mirror/` copy of your notes in the bucket so your vault can be read without the plugin.
- **Content on Demand:** Fresh devices download the vault structure immediately and render read-only placeholders until you open a note (or enable **Keep full copy**). Use **Free up space** to evict local copies safely once uploaded.
- **Self-Proving Device Identity:** Each device generates an Ed25519 key stored outside the vault folder (`app.saveLocalStorage`) and signs every batch and manifest.
- **History & Non-Destructive Revert:** Inspect collated note history (including `"external edit"` tags) and restore any historical version as a new CRDT commit.

## Setup

### 1. Set Up Your First Device
1. Create a bucket on an S3-compatible provider (e.g. [Backblaze B2](https://www.backblaze.com/b2/), Cloudflare R2, MinIO, AWS S3) and create an access key with read/write permissions to that bucket.
2. Open **Settings → Obsidian Plugin P2P → Bucket**.
3. Enter your **S3 endpoint**, **Region**, **Bucket name**, **Access key ID**, and **Secret access key**.
4. Click **Check bucket** to verify connectivity, versioning, and lifecycle status.
5. Click **Create vault in this bucket** to generate a shared `vaultId`, write `vault.json`, scan your vault, and upload the initial state.

### 2. Link Additional Devices (Link QR)
1. On your first device, open **Settings → Bucket → Show link QR** (or run the command **Show link QR**).
   - *Security note:* **Anyone who sees this code can read and change your vault.**
2. On your second device, open **Settings → Bucket → Scan / import link QR** and scan the QR code or paste the base64url link code.
3. The new device links to the same `vaultId`, catches up the vault tree with placeholders, and fetches notes on demand as you open them.

### 3. Keep Full Copy & Free Up Space
- **Keep full copy** (**Settings → This device**): Downloads all unfetched notes and attachments in the background (2 at a time) while Obsidian is in the foreground.
- **Free up space** (command **Free up space for current file/folder** or file-menu context action): Verifies there are no pending outbox uploads for each selected file, drops its local CRDT copy from IndexedDB, and replaces it with a deterministic read-only placeholder. Files with pending uploads are skipped.

## Commands

- **Check bucket** — Read-only check of list/get/`vault.json`/versioning/lifecycle status.
- **Sync now** — Immediately flush pending uploads and poll for remote updates.
- **Show link QR** — Display the Link QR code and copyable link code.
- **Fetch current file** — Download the currently open placeholder note on demand.
- **Free up space for current file/folder** — Evict local content safely back to a placeholder.
- **Export diagnostics** — Write a redacted diagnostics JSON bundle (`p2p-diagnostics-<timestamp>.json`) to the vault root.

## Development

1. `npm install`
2. `npm run dev` — Watch build (`esbuild`)
3. `npm run build` — Type-check (`tsc -noEmit`) and production bundle (`main.js` + `styles.css`)
4. `npm run lint` & `npm run lint:core` — ESLint checks (enforces zero `obsidian`/`svelte`/adapter imports in `src/core/**`)
5. `npm test` — Run full Jest unit, adapter, and simulation test suite
6. `npm run test:smoke` — Bundle and run `tests/smoke/core-smoke.ts` in plain Node (no Obsidian mock)

## System Overview

- **`src/`** — Plugin entry (`main.ts`), composition root (`bootstrapper.ts`), and R1 settings (`settings-types.ts`, `settings.ts`).
- **`src/core/`** — Pure, Node-runnable sync engine with zero Obsidian or Svelte imports:
  - `ports.ts`, `sync-core.ts`, `index.ts`
  - `model/` — Deterministic doc IDs, genesis content, `VaultModel`, `NoteStore`, pure `TreeView`
  - `bridge/` — `DiskBridge` (3-way merge, read-only placeholders, exact-hash rename detection) and `VaultFilter`
  - `sync/` — Signed envelopes, Ed25519 `DeviceIdentity`, crash-safe `Outbox`, `Uploader`, `BatchVerifier`, `Poller`, `Compactor` (manifests + `mirror/`), `ContentFetcher`, and `LogBuffer`/`BackupStatus` diagnostics
  - `history/` — `HistoryService`, `HistoryCollator`, `history-types`, `history-utils`
  - `testing/` — In-memory `ObjectStore`, `LocalStore`, and `DiskPort` doubles
- **`src/adapters/`** — Platform implementations:
  - `storage/` — `S3ObjectStore` (`@aws-sdk/client-s3` + `ObsidianHttpHandler`) and `IndexedDBLocalStore` (`p2p-sync-<vaultId>` v1)
  - `obsidian/` — `LocalSecureStore`, `ObsidianFileSystem`, `ObsidianVaultWatcher`, `status-bar`, `commands`, `open-hooks`
- **`src/ui/`** — Svelte 4 sidebar (Sync & History tabs), `BackupStatus`, `DownloadQueue`, `HistoryDiffView`, and `link-modals.ts`.
- **`archive/live-layer/`** — Archived legacy P2P/MQTT/WebRTC/LAN transport code (excluded from builds, lint, and tests; preserved as R3 reference).
