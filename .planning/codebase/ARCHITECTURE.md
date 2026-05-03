# System Architecture

## Architectural Patterns
- **Service-Oriented Architecture**: Decoupled services communicating via events and dependency injection.
- **Event-Driven**: Extensive use of the Obsidian `Events` bus and custom service emitters for sync orchestration.
- **Leader Election**: Automated leader/follower pattern for LAN environments to minimize network churn.

## Core Components
- **SyncOrchestrator**: The central "glue" that listens to local updates and network events, coordinating between storage and transmission.
- **NoteBlobService**: Manages the persistence of individual notes as CRDT blobs in IndexedDB.
- **LoroService**: Provides the low-level Loro CRDT operations and manages the primary `LoroDoc` instances.
- **NetworkManager**: Aggregates multiple generic `INetworkAdapter`s (e.g., Trystero, MQTT, Local) to provide a unified P2P transport layer. It handles multiplexing of outgoing messages and demultiplexing of incoming ones.

```mermaid
graph TD
    SyncOrchestrator -->|broadcast/send| NetworkManager
    NetworkManager -->|onMessage/onPeerJoin| SyncOrchestrator
    NetworkManager -->|multiplex| AdapterA[TrysteroAdapter:WebRTC]
    NetworkManager -->|multiplex| AdapterB[TrysteroAdapter:MQTT]
    NetworkManager -->|multiplex| AdapterC[TrysteroAdapter:Local]
    AdapterA -->|demultiplex| NetworkManager
    AdapterB -->|demultiplex| NetworkManager
    AdapterC -->|demultiplex| NetworkManager
```

- **ConflictResolver**: Handles semantic merging and conflict resolution for file path collisions and divergent content.

## Data Flow
1. **Local Edit**: User modifies a file -> `VaultSyncService` detects change -> `LoroDoc` update -> `NoteBlobService` saves update -> `SyncOrchestrator` triggers broadcast via `NetworkManager`.
2. **Remote Update**: `NetworkManager` receives a `SyncMessage` -> `SyncOrchestrator` routes it based on type -> `LoroDoc` merged -> `VaultSyncService` reconciles to disk.

## Lifecycle Management
- **Bootstrapper**: Handles the complex initialization sequence (Storage -> Loro -> Providers -> Orchestration).
- **SystemStateTracker**: Tracks the readiness of the system to prevent race conditions during boot.

---
*Last updated: 2026-05-02*
