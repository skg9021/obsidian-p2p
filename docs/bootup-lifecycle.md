# Bootup Lifecycle & Plugin Initialization

This document describes the critical initialization sequence of the P2P Sync plugin, from loading the binary snapshot to starting the network providers.

## Initialization Workflow

The plugin follows a "Snapshot-First" boot strategy. It attempts to re-hydrate the existing CRDT state from disk before deciding whether it needs to perform a full vault scan.

### 1. Registry Loading
On `onload`, the plugin calls `loadRegistrySnapshot()`.
- **Success**: The Loro CRDT document is re-hydrated with all historical metadata, PeerIDs, and frontiers. This is the **Active State**.
- **Fail**: If no `.loro` file exists (e.g., first install), the plugin transitions to a **Genesis State**.

### 2. Reconciliation Mode Selection
After loading the registry, the plugin selects one of two "Deep Reconciliation" paths:
1.  **`auditDisk()` (Incremental)**: If a snapshot was loaded, we perform an audit. This only reconciles changes made while the plugin was offline (e.g., via Notepad or Git). It preserves CRDT identity.
2.  **`bootstrapGenesisVault()` (Full)**: If no snapshot was found, we crawl the entire vault, compute hashes for every file, and create a brand-new Loro Tree. This gives the device a new identity in the swarm.

### 3. Presence & Networking
Once the local CRDT state is finalized (Audit or Bootstrap complete), the **ProviderManager** is initialized. This is when the PeerID is broadcast to the network and the metadata sync session begins.

---

## Sequence Diagram: Bootup & Initialization

```mermaid
sequenceDiagram
    participant Main as main.ts
    participant LS as LoroService
    participant VS as VaultSyncService
    participant Disk as adapter (.loro)
    participant NM as ProviderManager

    Main->>LS: loadRegistrySnapshot()
    LS->>Disk: readBinary('vault-state.loro')
    
    alt Snapshot Found
        Disk-->>LS: Uint8Array
        LS->>LS: importSnapshot()
        Note over LS: Re-bind Tree/Map handles
        LS->>VS: auditDisk()
        loop For each file on Disk
            VS->>VS: Compare Registry Hash
            alt Mismatch (Text)
                VS->>VS: text.update()
            else Mismatch (Binary)
                VS->>VS: Rename to (Conflict)
            else Missing local
                VS->>VS: handleLocalDelete()
            end
        end
    else No Snapshot Found
        LS->>VS: bootstrapGenesisVault()
        Note over VS: Recursive Folder Crawl
        Note over VS: Compute SHA-256 for all files
        VS->>LS: commit()
    end

    Main->>NM: initialize(doc)
    NM->>NM: Start Rooms/Signaling
    Note right of NM: Broadcast Presence
```

## Summary of Initial States
| State | Trigger | Logic Used | Network Identity |
| :--- | :--- | :--- | :--- |
| **Warm Boot** | `.loro` file exists | `auditDisk()` | **Conserved** (Prevents Frontier Not Found) |
| **Cold Boot** | First install | `bootstrapGenesisVault()` | **New** (Creates fresh PeerID) |
| **Recovery** | Hard Reset | `bootstrapGenesisVault()` | **Reset** (Identity purged) |
