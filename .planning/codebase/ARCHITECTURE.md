# System Architecture

## Architectural Patterns
- **Service-Oriented Architecture**: Decoupled services communicating via events and dependency injection.
- **Event-Driven**: Extensive use of the Obsidian `Events` bus and custom service emitters for sync orchestration.
- **Leader Election**: Automated leader/follower pattern for LAN environments to minimize network churn.

## Core Components
- **SyncOrchestrator**: The central "glue" that listens to local updates and network events, coordinating between storage and transmission.
- **NoteBlobService**: Manages the persistence of individual notes as CRDT blobs in IndexedDB.
- **LoroService**: Provides the low-level Loro CRDT operations and manages the primary `LoroDoc` instances.
- **ProviderManager**: Orchestrates different network strategies (Local, MQTT, S3).
- **ConflictResolver**: Handles semantic merging and conflict resolution for file path collisions and divergent content.

## Data Flow
1. **Local Edit**: User modifies a file -> `VaultSyncService` detects change -> `LoroDoc` update -> `NoteBlobService` saves update -> `SyncOrchestrator` triggers broadcast.
2. **Remote Update**: `ProviderManager` receives delta -> `SyncOrchestrator` delegates to `NoteBlobService` -> `LoroDoc` merged -> `VaultSyncService` reconciles to disk.

## Lifecycle Management
- **Bootstrapper**: Handles the complex initialization sequence (Storage -> Loro -> Providers -> Orchestration).
- **SystemStateTracker**: Tracks the readiness of the system to prevent race conditions during boot.

---
*Last updated: 2026-04-22*
