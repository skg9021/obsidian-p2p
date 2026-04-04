# Changelog

All notable changes to this project will be documented in this file.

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
