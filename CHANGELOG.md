# Changelog

All notable changes to this project will be documented in this file.

## [0.3.0]

### Breaking Changes
- **Unpublished R1 development vaults must be recreated:** Envelope format v1 was redefined in place (D24) for end-to-end encryption and membership verification with no automatic migration; create a fresh vault and copy notes over.
- **Plaintext `mirror/` removed (D17):** Plain-markdown bucket mirrors are no longer written so bucket contents remain end-to-end encrypted.
- **Secrets moved out of `data.json`:** Bucket credentials (`accessKeyId`, `secretAccessKey`), device signing keys, and cached key rings are stored exclusively in per-device `LocalSecureStore`.
- **QR payload format (`v: 1`):** Typed `invite` and `relink` QR codes replace R1 link QR payloads.

### Added
- **Cryptographic Membership & Access Control:** Signed, hash-chained member log stored outside Loro CRDT documents (`owner` and `editor` roles, per-device Ed25519/X25519 identities), synchronous member-gated batch verification with deterministic Loro peer-ID proofs, and persistent Quarantine (`Held back` panel with Retry).
- **Asynchronous Invites, Device Linking & Re-link Codes:** Single-use 24-hour invite QR codes with offline approval, key fingerprint comparison (`XXXX-XXXX-XXXX`), pending-join outbox queuing, `"Add device for…"` multi-device linking, and re-link QR codes for credential updates and recovery.
- **End-to-End Encrypted Bucket (XChaCha20-Poly1305):** All envelopes (`batch`, `snapshot`, `manifest`, `member`, `invite`, `gc-log`) and attachments (`blobs/`) encrypted with XChaCha20-Poly1305 under rotatable vault-secret epoch keys (`HKDF-SHA256`) and X25519 sealed key rings using one shared bucket credential without version-delete permission.
- **Member & Device Removal with Key Rotation:** One-action person or single-device removal recording sequence cutoffs, rotating the vault secret to epoch `n + 1` sealed only to remaining active devices (plus recovery key), reconciling concurrent races, halting removed devices, and converging via `adopts` heartbeats.
- **Owner Access Recovery:** Optional 14-group Base32 recovery key (`RecoveryCodeModal` with group-14 checksum confirmation) and `"Recover owner access"` (`RecoverOwnerModal`) to add a new owner device via a recovery-signed member-log entry.
- **Authors in History & Syncing Revert:** History sessions attributed to `displayName (deviceName)` (`"Initial content"` for genesis, `"removed"` and `"external edit"` badges), deduplicated and colored by `personId`, with forward-change reverts.
- **Owner-Only Snapshots & Integrity Checks:** Owner-exclusive compaction writing content-addressed encrypted snapshots and owner-signed manifests, non-owner manifest rejection (`ignored-manifest` warning), gap/overwrite detection linked to `docs/help/restore-hidden-file.md`, and note `textHash` divergence checks.
- **Weekly Owner Cleanup & Storage Diagnostics:** Owner-only garbage collection (`gcIntervalDays: 7`, daily at ≥ 75% quota; `gcGraceDays: 180` with 24-hour minimum floor), O(1) owner-signed `gc-log`, protected `members/log/`, `gc-log/`, `blobs/`, and `vault.json` prefixes, bucket versioning/lifecycle checks (≥ 30 days), and storage usage + last owner snapshot age in `BackupStatus` and the status bar.

### Changed
- Default poll interval increased to `90` seconds with strict active-device polling.
- Diagnostic log redaction extended to strip `displayName`, `deviceName`, `accessKeyId`, `secretAccessKey`, and `token`.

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
