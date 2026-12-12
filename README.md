# Obsidian Plugin P2P

A peer-to-peer synchronization plugin for [Obsidian](https://obsidian.md) using [Loro CRDTs](https://loro.dev). Supports real-time local network and internet sync, with advanced state management and offline catch-up via decentralized backends.

## Key Features

- **P2P Synchronization**: Direct device-to-device sync without mandatory cloud intermediaries.
- **Loro CRDTs**: High-performance, robust conflict resolution for markdown notes and folder structures.
- **Local Network Sync**: Automatic discovery and high-speed sync over same Wi-Fi using WebRTC and local servers.
- **Internet Sync**: Global connectivity via MQTT discovery and Trystero-based signaling.
- **Mailbox Backends**: Optional offline catch-up via Firebase or Upstash Redis (stores CRDT deltas while you are away).
- **S3 Snapshots**: Durable backups and binary asset storage on any S3-compatible provider.
- **Live Cursors**: See where your other devices are editing in real-time.

## Usage

1. Install the plugin in Obsidian.
2. Open **Settings > P2P Sync** and configure your device name and secret key.
3. Enable **Local Network Sync** (for same Wi-Fi) or **MQTT Discovery** (for internet sync).
4. Optionally configure a **Mailbox Backend** (Firebase or Upstash Redis) for offline catch-up sync.
5. Optionally configure **S3 Storage** for durable snapshots and binary asset storage.

---

## Mailbox Backend Setup

The Mailbox Backend stores batched CRDT deltas so peers can catch up after being offline. You can choose **one** backend: Firebase or Upstash Redis.

### Option A: Firebase Setup

1. Go to the [Firebase Console](https://console.firebase.google.com/) and sign in with your Google account.
2. Click **Create a project** (or **Add project**). Name it (e.g., `obsidian-p2p-sync`). Disable Google Analytics.
3. Click the **Web** icon (`</>`) to add a Firebase app. Register it with a nickname.
4. Copy the `firebaseConfig` values: `apiKey`, `authDomain`, `projectId`, `appId`.
5. Go to **Build > Realtime Database** → **Create Database** → Start in **Test mode**.
6. Go to **Build > Authentication** → **Get Started** → Enable the **Anonymous** sign-in provider.
7. In Obsidian, set **Mailbox Backend** to `Firebase` and paste the credentials.

### Option B: Upstash Redis Setup (Free, No Credit Card)

1. Go to [Upstash Console](https://console.upstash.com/) and create a free account (no credit card required).
2. Click **Create Database**. Choose a name (e.g., `obsidian-sync`) and select a region close to you.
3. On the database details page, copy:
   - **REST URL** (e.g., `https://xyz-abc.upstash.io`)
   - **REST Token** (click "Show" to reveal)
4. In Obsidian, set **Mailbox Backend** to `Upstash Redis` and paste the URL and Token.

---

## S3 Storage Setup (Optional)

S3-compatible storage is used for durable full-state snapshots and binary asset storage.

1. Create a bucket on any S3-compatible provider (e.g., [Backblaze B2](https://www.backblaze.com/b2/), AWS S3, MinIO).
2. Create an Application Key with read/write access to the bucket.
3. In Obsidian, enable **S3 Sync** and enter your Endpoint URL, Region, Access Key, Secret Key, and Bucket Name.

---

## Settings Reference

| Setting | Description |
|---|---|
| **Device Name** | Unique name for this device in the P2P network |
| **Secret Key** | Shared encryption key (must match on all devices) |
| **User Color** | Color used for your live cursor |
| **Enable Local Network Sync** | Discover and sync with devices on the same Wi-Fi |
| **Force Server Mode** | (Desktop only) Force this device to act as the LAN server |
| **Enable MQTT Discovery** | Connect via an MQTT broker for internet-based sync |
| **Mailbox Backend** | Choose `None`, `Firebase`, or `Upstash Redis` for offline catch-up |
| **Enable S3 Sync** | Enable durable snapshot storage on S3-compatible backend |
| **Trash Retention (Days)** | Days before soft-deleted files are permanently removed |
| **Snapshot Interval (Min)** | How often the Leader uploads full state to S3 |

---

## Troubleshooting & Diagnostics

### Sync Dashboard
Open the **P2P Sync Health** view (available in the ribbon or command palette) to:
- Monitor **Active Transfers** with live progress bars.
- See all **Connected Peers** and their connection source (LAN/Internet).
- Resolve **Divergent Path Conflicts** which are automatically highlighted.

### Master Reset
If the sync engine enters an inconsistent state, use the command:
`P2P: RESET Sync Engine (Master Clean Slate)`
*Note: This wipes IndexedDB and CRDT history but strictly preserves your local vault files.*

## Development

1. `npm install`
2. `npm run dev` to start watching for changes
3. `npm run build` to build for production

---

## System Overview

Obsidian Plugin P2P is organized as a layered TypeScript + Svelte Obsidian plugin backed by WASM Loro CRDTs:

- **Composition & Plugin Shell (`src/`)**: `P2PSyncPlugin` owns Obsidian lifecycle hooks, commands, settings UI, and CodeMirror cursor integration, delegating service wiring and phased startup (`BOOTING -> HYDRATING -> RECONCILING -> RECONCILED -> READY`) to `P2PBootstrapper`.
- **Core Runtime (`src/core/`)**: Obsidian-decoupled contracts (`interfaces/`), CRDT document/repository management, multi-adapter `NetworkManager`, 21-message `SyncOrchestrator`, chunked `FileTransferService`, conflict resolution, presence, history, and leader election (`engine/`), plus bidirectional disk-to-CRDT reconciliation (`reconciler/`).
- **Platform & External Adapters (`src/adapters/`)**: P2P transports (Trystero MQTT/WebRTC/local WebSocket, LAN UDP discovery/host election) and offline mailbox backends (Firebase RTDB, Upstash Redis) in `network/`, Obsidian Vault filesystem/watcher and Loro syncable document adapters in `obsidian/`, and IndexedDB v4 + S3 snapshot/CAS storage in `storage/`.
- **UI & Utilities (`src/ui/`, `src/utils/`)**: Svelte 4 sidebar, room/network status, sync health, and semantic diff/history views fed by `loroState`, alongside shared primitives (`GreedyBatcher`, `LruCache`, `logger`, `NodeMetadata`) and `requestUrl`-backed Fetch/Smithy HTTP handlers.

## Local Interface & Invariants

Root build, test, release, and diagnostic scripts:

- `[esbuild.config.mjs:context]` — Bundles `src/main.ts` to `main.js` (`format: "cjs"`, `target: "es2022"`, `sourcemap: "inline"`, `minify: false`). Accepts CLI arg `production` for one-shot rebuild + `process.exit(0)` vs `context.watch()`. Externalizes `obsidian`, `electron`, 22 `@codemirror/*` packages, and Node `builtin-modules`.
- `[esbuild.config.mjs:loroOptimizedBase64Plugin]` — Resolves `loro-crdt` to `node_modules/loro-crdt/base64/index.js`, optimizes `loro_wasm_bg.wasm` in `production` mode via `npx wasm-opt -Oz` cached by SHA-256 in `.cache/loro-wasm/optimized-<sha256>.wasm` (falling back to original WASM on error), and exports `initLoro`.
- `[esbuild.config.mjs:aliasPlugin]` — Remaps `ws` -> `node_modules/ws/index.js`, `trystero/mqtt` -> `src/mqtt-patched.ts`, `trystero/src/strategy.js`, and `trystero/src/utils.js`.
- `[esbuild.config.mjs:copyStylesPlugin]` & `[esbuild.config.mjs:svelteSideEffectsPlugin]` — Merges `src/ui/nexus-sync-tokens.css` and `src/styles.css` into root `styles.css` on every build end, and marks `/\.svelte$/` imports with `sideEffects: true`.
- `[jest.config.js:module.exports]` — `ts-jest` Node test configuration matching `**/tests/**/*.test.ts` with `testTimeout: 2000`, mapping `^obsidian$` to `<rootDir>/tests/__mocks__/obsidian.ts`, and transforming `@trystero-p2p`/`trystero` inside `node_modules`.
- `[version-bump.mjs:targetVersion]` — Reads `process.env.npm_package_version`, updates `manifest.json` (`version` while preserving `minAppVersion`) and `versions.json` with tab indentation.
- `[debug-network.mjs:os.networkInterfaces]` — Standalone diagnostic script printing non-internal IPv4 addresses (`net.family === 'IPv4' && !net.internal`).
- `[ralph-watchdog.sh:THRESHOLD]` — Polls the newest `.ralph/events-*.jsonl` every `30s` and flags stalls when inactivity reaches `$1` minutes (default `5`); exits `1` if no event log exists.

## Subdirectories & System Boundaries

- [src](./src/README.md) — Plugin entry point (`P2PSyncPlugin`), phased `P2PBootstrapper`, settings UI, live-cursor CodeMirror extension, AES-GCM `SecurityService`, and patched MQTT strategy.
  - [src/adapters](./src/adapters/README.md) — External and platform adapter boundary grouping:
    - [src/adapters/network](./src/adapters/network/README.md) — Trystero/WebRTC/local WebSocket transports, desktop LAN UDP discovery & host election, local signaling server, and Firebase/Redis mailbox sync.
    - [src/adapters/obsidian](./src/adapters/obsidian/README.md) — `ObsidianFileSystem`, echo-suppressing `ObsidianVaultWatcher`, and `LoroSyncableDocument`.
    - [src/adapters/storage](./src/adapters/storage/README.md) — IndexedDB v4 persistence (`snapshots`, `metadata`, `mappings`), `S3SyncService`, and `S3FallbackManager`.
  - [src/core](./src/core/README.md) — Obsidian-decoupled sync architecture grouping:
    - [src/core/interfaces](./src/core/interfaces/README.md) — `SystemState` lifecycle enum, 21-type `SyncMessage` wire protocol, `MailboxBackend`, and storage/network/CRDT interfaces.
    - [src/core/engine](./src/core/engine/README.md) — `LoroCore`, `LoroService`, `DocRepository`, `NetworkManager`, `SyncOrchestrator`, `FileTransferService`, `ConflictResolver`, `LeaderElectionService`, `PresenceService`, `HistoryService`, and `ConfigSharingService`.
    - [src/core/reconciler](./src/core/reconciler/README.md) — `VaultReconciler`, `ReconciliationState`, and `VaultFilter`.
  - [src/ui](./src/ui/README.md) — Reactive `loroState`/`docStore` Svelte stores, QR/manual pairing modals, and child UI packages (`components/`, `utils/`, `views/`).
  - [src/utils](./src/utils/README.md) — `GreedyBatcher`, `LruCache`, `logger`, `NodeMetadata`, history display utilities, `obsidianFetch`, and `ObsidianHttpHandler`.

## Global Invariants

- **Phased Lifecycle Gating**: `SystemState` progresses strictly `BOOTING (0) -> HYDRATING (1) -> RECONCILING (2) -> RECONCILED (3) -> READY (4)`. `SyncOrchestrator`, workspace `file-open` listeners, history polling, and `p2p-full-reset` gate execution on `SystemState.READY`; incoming sync manifests are further deferred until `VaultReconciler.isStable` is true.
- **Deterministic Conflict & Leadership Convergence**: Sibling path collisions resolve deterministically across peers (`ConflictResolver` by lowest Lamport clock then alphanumeric `peer_id`; `VaultReconciler` by hash presence, higher `mtime`, and smaller `nodeId`). Leadership (`LeaderElectionService`) elects the lexicographically lowest `peerId` among connected peers to guard destructive S3 snapshots/trash/scrubbing and mailbox purges.
- **Echo-Safe Vault Reconciliation**: `VaultReconciler.applyToDisk` suppresses vault watcher feedback via one-shot `ObsidianVaultWatcher.ignoreNext` before writing and filters ignored paths (`.obsidian`, `.trash`, `.git`, `.DS_Store`, `desktop.ini`) via `VaultFilter`.
- **Platform Boundaries**: Desktop-only Node modules (`dgram`, `ws`, `os`) in `LANDiscoveryService`, `LocalServerService`, and `LocalNetworkHostElectionService` are disabled on `Platform.isMobile`; mobile peers never self-promote to LAN signaling host.
- **Bounded Resource Usage**: Per-note `LoroDoc` instances are bounded in RAM by `DocRepository`'s `LruCache` (default `30`, configurable `1..50`) with force-flush on eviction; `FileTransferService` caps concurrent binary downloads at `5` and enforces `maxSyncFileSize`.

## Global Side Effects

- **Local Persistence & Vault I/O**: Reads/writes Obsidian vault files and folders via `app.vault`, persists CRDT snapshots/metadata/mappings in IndexedDB v4 (`p2p-note-blobs-${vaultId}`), and stores peer identity, mailbox cursors, and S3 checkpoints in `localStorage` and Obsidian plugin `data.json`.
- **Network & External Services**: Opens WebRTC data channels (Trystero), MQTT/local WebSocket signaling connections, desktop UDP multicast (`224.0.0.114:41238`) and WebSocket servers (`0.0.0.0:{localSyncPort}`), and outbound HTTP requests via `fetch` or Obsidian `requestUrl` to Firebase RTDB/Identity Toolkit, Upstash Redis REST, and S3-compatible object storage.
- **Build Artifacts**: `esbuild.config.mjs` writes `main.js`, `styles.css`, and `.cache/loro-wasm/optimized-<sha256>.wasm`; `version-bump.mjs` overwrites `manifest.json` and `versions.json`.

## System Verification

- Run: `npm test`

## License

[GNU GPL-3.0-or-later](LICENSE)