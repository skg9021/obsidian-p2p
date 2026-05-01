# High-Level System Architecture (v1.1)

## Overview
The Obsidian P2P Sync Engine is a local-first, peer-to-peer synchronization system built on top of the **Loro CRDT** library. It provides real-time collaboration and offline reconciliation logic without a central server, utilizing a **Registry-First** architecture for high performance and binary efficiency.

---

## Component Diagram (Modular SOLID Architecture)

The system is decoupled into specialized services to ensure maintainability and testability.

```mermaid
graph TD
    subgraph UI Layer
        SD[Sync Dashboard] --> |Polls| LS[Loro Service]
        SB[Status Bar] --> LS
    end

    subgraph Sync Facade
        LS --> |Delegates| VSY[Vault Sync Service]
        LS --> |Metrics| LC[Loro Core]
    end

    subgraph Registry Layer
        LC --> VR[(Vault Registry)]
        LC --> AR[(Asset Registry)]
        LC --> TR[(Loro Tree)]
    end

    subgraph Binary & Network Layer
        FT[File Transfer Service] --> |Probes| AP[Asset Prober]
        FT --> |Reassembling| CE[Chunk Engine]
        AP --> |Multiplexed SyncMessages| NM[Network Manager]
        NM --> TA_WebRTC[Trystero Adapter: WebRTC]
        NM --> TA_MQTT[Trystero Adapter: MQTT]
        NM --> TA_Local[Trystero Adapter: LAN]
    end

    subgraph Resolution
        VSY --> |Deduplicate| CR[Conflict Resolver]
        FT --> |Path Resolution| VR
        NM --> SO[Sync Orchestrator]
    end
```

---

## Core Pillars

### 1. Registry-First Schema (Milestone 4)
Instead of storing heavy metadata (like file owners or full histories) inside the CRDT tree nodes, we use a central **`vault_registry`** (LoroMap).
- **Tree-to-Hash Mapping**: $O(1)$ lookup for a file's content hash based on its TreeID.
- **CAS Integration**: All binary files are Content-Addressable. If two files have the same hash, they share a single storage entry.

### 2. Abstracted Network Transport (Milestone 3)
The system decouples the synchronization protocol from the underlying transport mechanism.
- **Network Manager**: Aggregates multiple parallel transport strategies (WebRTC, MQTT, LAN) into a single event stream.
- **Multiplexed Wire Protocol**: All P2P communication uses a strongly-typed `SyncMessage` union, multiplexed over a single transport channel per adapter.
- **Sync Orchestrator**: Responsible for demultiplexing incoming messages and routing them to protocol-specific handlers (CRDT updates, presence, file probes).

### 3. Ephemeral Gossip Discovery
We removed the persistent `owners[]` array from the CRDT to eliminate metadata bloat.
- **The Probe**: When a peer needs a file, it broadcasts an `f-probe` via the Network Manager.
- **The Response**: Peers check their local metadata and reply with an `f-probe-res` containing their PeerID.
- **Benefits**: Zero permanent metadata overhead for discovery; handles dynamic joining/leaving naturally across different network topologies.

### 4. Chunked Binary Streaming
Binary files (images, PDFs, videos) are too large for standard CRDT updates.
- **Chunk Engine**: Splits files into 64KB chunks for reliable WebRTC transmission.
- **Reassembly Buffer**: In-memory (RAM) and persistent (IndexedDB) buffering ensures partial downloads survive restarts.
- **Path-at-Finish Resolution**: If a file is renamed *during* a 5-minute download, the system resolves the **current** path from the Loro Registry at the exact moment of reassembly completion, preventing "Ghost File" creation.

---

## Data Model (The Loro Doc)
- **`vault_structure` (Tree)**: The hierarchical skeleton (folders/files).
- **`vault_registry` (Map)**: Metadata (filename, hash, type, lamport).
- **`asset-registry` (Map)**: Global asset metadata (size, mime-type).
- **`peer-metadata` (Map)**: Presence data (names, colors, IP addresses).

---

## Recovery & Diagnostics
- **Master Reset**: A debug command that wipes Loro history and IndexedDB caches while preserving local vault files. Used to rescue nodes from severe sync loops.
- **Sync Health View**: Provides real-time visibility into active transfers and detected conflicts.

---

## Security & Privacy
- **E2E Room Isolation**: The `secretKey` acts as a room namespace.
- **Local-First**: Data never reaches a third-party server (unless manual S3 fallback is enabled).
