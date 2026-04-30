# P2P Plugin Booting Phases

This document outlines the lifecycle and initialization sequence of the P2P Sync plugin. It describes which classes are instantiated and when they become fully operational.

## Phase Overview

The boot process is divided into a synchronous "shell" (Obsidian `onload`) and a phased asynchronous boot sequence managed by the `P2PBootstrapper`.

### Pre-Boot (Obsidian Lifecycle)

These events occur when Obsidian loads the plugin.

| Class | Event / Status | Phase / Context |
| :--- | :--- | :--- |
| `P2PSyncPlugin` | **Constructor** | Called by Obsidian runtime. |
| `P2PSyncPlugin` | `onload()` | Obsidian entry point. |

### Before Phase (P2PBootstrapper Constructor)

These classes are instantiated synchronously inside the `P2PBootstrapper` constructor, *before* the phased boot sequence begins.

| Class | Status | Context |
| :--- | :--- | :--- |
| `P2PBootstrapper` | **Constructor** called. | Instantiated inside `plugin.onload()`. |
| `SystemStateTracker` | **Constructor** called. | Instantiated inside `P2PBootstrapper` constructor. |
| `ProviderManager` | **Constructor** called. | Instantiated inside `P2PBootstrapper` constructor. |
| `LocalStrategy` | **Constructor** called. | Registered inside `P2PBootstrapper` constructor. |
| `MqttStrategy` | **Constructor** called. | Registered inside `P2PBootstrapper` constructor. |

---

## Phased Boot Sequence (`P2PBootstrapper.boot`)

Triggered on `app.workspace.onLayoutReady`.

### Phase 0: Pure Instantiation
**Goal:** Create service instances with NO side effects (no storage access, no network).

| Class | Status |
| :--- | :--- |
| `IndexedDBStorageProvider` | **Constructor** called. |
| `NoteBlobService` | **Constructor** called. |
| `LoroCore` | **Constructor** called. |
| `TreeIndexService` | **Constructor** called. |
| `ConflictResolver` | **Constructor** called. |
| `VaultSyncService` | **Constructor** called. |
| `PresenceService` | **Constructor** called. |
| `HistoryService` | **Constructor** called. |
| `LoroService` | **Constructor** called. |
| `SyncOrchestrator` | **Constructor** called. |
| `SecurityService` | **Constructor** called. |
| `LeaderElectionService` | **Constructor** called. |
| `VaultReconciler` | **Constructor** called. |
| `AssetProber` | **Constructor** called. |
| `ChunkEngine` | **Constructor** called. |
| `S3FallbackManager` | **Constructor** called. |
| `S3SyncService` | **Constructor** called. |
| `FileTransferService` | **Constructor** called. |
| `ConfigSharingService` | **Constructor** called. |
| `LocalServerService` | **Constructor** called. |
| `LocalNetworkHostElectionService` | **Constructor** called. |

### Phase 1: Infrastructure & Storage (`SystemState.HYDRATING`)
**Goal:** Prepare persistence layers.

| Class | Method | Event |
| :--- | :--- | :--- |
| `IndexedDBStorageProvider` | `.initialize()` | Opens the database. |
| `NoteBlobService` | `.initialize()` | Connects to storage. |

### Phase 2: WASM & CRDT Loading
**Goal:** Initialize the heavy Loro engine and re-hydrate registry.

| Class | Method | Event |
| :--- | :--- | :--- |
| `loro-crdt` | `initLoro()` | WASM module loaded. |
| `LoroCore` | `.initialize(loro)` | Sets up the base Loro document. |
| `LoroService` | `.loadRegistrySnapshot()` | Hydrates state from disk. |
| `LoroService` | `.initializeSubServices(loro)` | Hot-swaps WASM references into sub-services. |
| `ProviderManager` | `.setupLoro()` | Links networking to the CRDT doc. |

### Phase 3: Local Disk Reconciliation (`SystemState.RECONCILING`)
**Goal:** Sync physical vault files with CRDT index (Offline logic).

| Class | Method | Event |
| :--- | :--- | :--- |
| `LoroService` | `.auditDisk()` | Deep scan of the vault to verify integrity. |

### Phase 4: Network READY (`SystemState.READY`)
**Goal:** Enable synchronization and discovery.

| Class | Method | Event |
| :--- | :--- | :--- |
| `LoroService` | `.startSyncSubscriptions()`| Begins watching CRDT changes. |
| `SyncOrchestrator` | `.initialize()` | Starts the main sync loop. |
| `FileTransferService` | `.initialize()` | Cleans up pending transfers. |
| `ConfigSharingService` | `.setupProviderActions()`| Called inside `onPeersUpdated` callback. |
| `LocalNetworkHostElectionService` | `.initialize()` | Starts local leader election (if enabled). |
| `ProviderManager` | `.connectStrategy('mqtt')` | Establishes signaling connection (if enabled). |
