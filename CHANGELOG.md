# Changelog

All notable changes to this project will be documented in this file.

## [0.2.0] - 2026-12-20

### Breaking Changes
- **Serverless Sync R1 Architecture (no automatic migration from `0.1.x`):** Replaced legacy P2P/MQTT/WebRTC/LAN/mailbox sync, leader election, and `secretKey` configuration with leaderless S3-compatible bucket sync (`settingsVersion: 1`, IndexedDB `p2p-sync-<vaultId>` v1). Existing `0.1.x` users must configure bucket settings fresh and link devices via Link QR.

### Added
- **Node-Runnable Core (`src/core/`):** Decoupled CRDT vault/note model (`model/`), 3-way merge disk bridge with read-only placeholders and exact-hash rename detection (`bridge/`), durable bucket sync engine (`sync/`), history service (`history/`), and in-memory test doubles (`testing/`), verified by ESLint import boundaries and a plain-Node smoke test.
- **Create-Only Bucket Sync & Compaction:** Signed `OP2P` envelopes with self-proving Ed25519 device IDs stored in `app.saveLocalStorage`, crash-safe outbox, lazy `If-None-Match` fallback, cumulative manifests, sequential compaction, and plain-markdown `mirror/` projection. Nothing in R1 deletes bucket objects.
- **Content on Demand:** Fast placeholder catch-up on new devices, on-demand note and embedded-attachment fetching, background **Keep full copy** queue, and outbox-guarded **Free up space**.
- **Diagnostics & UI:** Status bar indicator, Sync sidebar (`BackupStatus`, `DownloadQueue`), History sidebar with `"external edit"` tagging and non-destructive `core.revert`, 3-section settings UI (**Bucket**, **This device**, **Diagnostics**), `ShowLinkQrModal` / `ScanLinkQrModal`, and redacted diagnostics export (`p2p-diagnostics-*.json`).

### Removed / Archived
- Archived legacy live-layer P2P/MQTT/WebRTC/LAN transport and cursor code under `archive/live-layer/` (excluded from compilation, linting, and tests; retained as R3 reference).
- Removed legacy leader election, conflict-file resolver, Firebase/Upstash mailbox backends, `secretKey` security module, and obsolete dependencies (`mqtt`, `trystero`, `@trystero-p2p/firebase`, `ws`, `@codemirror/{state,view}`).

## [Unreleased] - 2026-04-04

### Added
- **Composition Root**: Introduced `P2PBootstrapper` to handle all service instantiations and dependency injection in a centralized, predictable manner.
- **Phased Initialization**: Implemented a strict boot sequence (Hydrating -> Reconciling -> Ready) to ensure the vault is fully indexed before network synchronization begins.
- **Comprehensive Documentation**: Added JSDoc comments to all major methods in `LoroService`, `FileTransferService`, `LoroCore`, and `Bootstrapper` for better maintainability.
- **Service Proxies**: Added convenience getters in `main.ts` to access core services through the bootstrapper while maintaining backward compatibility.

### Changed
- **Architectural Decoupling**: Completely decoupled `LoroService` (CRDT engine) from `ProviderManager` (Networking stack). The data layer no longer has knowledge of network strategies.
- **Refactored `LoroService`**: Split `initializeSubServices` from `startSyncSubscriptions` to allow for offline reconciliation before activating reactive sync.
- **Local Network Stability**: Optimized `LocalStrategy` to prevent redundant connections and ensure it only refreshes when the Loro document or signaling URL actually changes.

### Fixed
- **Redundant Local Connections**: Implemented a connection guarding flag in `LocalStrategy` to prevent simultaneous overlapping connection attempts that were causing redundant subscribers on the signaling server.
- **Auto-Election Boot Bug**: Integrated `LocalServerService` and `LocalNetworkHostElectionService` into the `P2PBootstrapper` to ensure they are automatically started during the phased boot process, removing the need to "force" server mode manually.
- **Local Connection Loop**: Resolved an infinite reconnection loop in the Trystero Local strategy caused by aggressive socket closing on topic unsubscription.
- **Zombie Connections**: Fixed an issue where `localhost` addresses were persisted in settings after a host stopped, causing failed connection attempts.
- **Missing Feature Services**: Restored instantiations for `S3SyncService`, `ConfigSharingService`, and `LeaderElectionService` which were lost during refactoring.
- **UI Refresh Bug**: Restored the missing `setInterval` polling and `loro:doc-replaced` listeners in `main.ts` responsible for UI status updates.
- **Svelte Build Warnings**: Fixed "loroState is not defined" warnings in Svelte components by adding explicit store references to prevent preprocessor stripping.
- **TypeError in Note Sync**: Fixed a `TypeError: undefined is not iterable` in `SyncOrchestrator` caused by redundant/mismatched event listeners.
- **Settings Port Sync**: Synchronized the default local signaling port to `3030` across all services.
