# Initialization & Constructor Sequence

This document outlines the choreography of the P2P sync engine's initialization, highlighting the dependencies and the order of operations.

## Current "As-Is" Sequence

The current initialization is split into two main phases inside `main.ts`:
1. **Composition Root (`initializePlugin`)**: Synchronous constructor calls.
2. **Execution Root (`initializeP2P`)**: Asynchronous heavy lifting (WASM, Snapshot, Audit, Networking).

### 1. Constructor Sequence (Composition Root)
These are called in `initializePlugin()`. Services are created but mostly inert.

```mermaid
sequenceDiagram
    participant Plugin as P2PSyncPlugin
    participant Blob as NoteBlobService
    participant PM as ProviderManager
    participant LS as LoroService
    participant SO as SyncOrchestrator
    participant FT as FileTransferService

    Plugin->>Blob: new NoteBlobService()
    Plugin->>PM: new ProviderManager()
    Plugin->>LS: new LoroService()
    LS->>LS: new VaultSyncService()
    Plugin->>SO: new SyncOrchestrator()
    SO->>SO: setupEventListeners()
```

### 2. Initialization Task Flow (The "Choreography")
This is the current fragile sequence in `initializeP2P()`.

```mermaid
flowchart TD
    Start[Plugin Load] --> LoroInit[loroService.initialize]
    LoroInit -->|WASM Load| SyncDoc[doc.subscribe - HAZARD]
    SyncDoc --> BlobInit[noteBlobService.initialize]
    BlobInit --> LoadSnap[loroService.loadRegistrySnapshot]
    
    LoadSnap -->|Exists| Audit[loroService.auditDisk]
    Audit -->|Cache Warmed| NetInit[providerManager.initialize]
    
    LoadSnap -->|New| Bootstrap[loroService.bootstrapGenesisVault]
    Bootstrap --> NetInit
    
    NetInit --> Connect[Strategy Connection]
    Connect -->|MQTT/Local| Ready[Sync Active]
```

> [!WARNING]
> **Initialization Hazard**: `doc.subscribe` currently fires inside `loroService.initialize()`. If a remote update arrives while `auditDisk()` is still running, it can cause data inconsistency or race conditions in the `localPathCache`.

---

## Proposed "To-Be" Orchestrated Sequence

The goal is to move the ordering logic from `main.ts` into a `SyncLifecycleManager` and decouple **Activation** from **Creation**.

### Optimized Lifecycle States

| State | Action | Internal Readiness |
| :--- | :--- | :--- |
| **BOOTING** | `initialize()` | WASM Loaded, Services created but silent. |
| **RECONCILING** | `auditDisk()` | Snapshot loaded, physical disk reconciled, cache warm. |
| **ACTIVE** | `activate()` | Loro subscription enabled, Networking connected. |

```mermaid
sequenceDiagram
    participant Orchestrator as SyncLifecycleManager
    participant Loro as LoroService
    participant Audit as VaultSyncService
    participant Net as ProviderManager

    Note over Orchestrator: State: BOOTING
    Orchestrator->>Loro: initialize() (WASM Load)
    Orchestrator->>Loro: loadRegistrySnapshot()
    
    Note over Orchestrator: State: RECONCILING
    Orchestrator->>Audit: auditDisk()
    Audit-->>Orchestrator: Cache Warm & Disk Consistent
    
    Note over Orchestrator: State: ACTIVE
    Orchestrator->>Loro: activate() (Subscribe to Changes)
    Orchestrator->>Net: connectAll() (Start P2P)
```

> [!TIP]
> By delaying the `Loro.activate()` call until after `auditDisk()` returns, we ensure that no remote sync events can ever conflict with the initial disk reconciliation.
