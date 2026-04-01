# Sync Reconciliation & Proactive Handshaking

This document outlines the two-tier reconciliation strategy used to prevent sync stalls, "Frontier Not Found" loops, and "Movable Tree" crashes.

## Overview
Synchronization is split into two modes:
1.  **High-Fidelity Audit** (At Bootup): Reconciles physical disk with CRDT.
2.  **Semantic Resolution** (Periodic): Reconciles CRDT name/hierarchy collisions after network updates.

---

## 1. High-Fidelity Audit (`auditDisk`)
The `auditDisk` method in `VaultSyncService.ts` is the first line of defense after a plugin restart. It performs a full scan of the Obsidian Vault to identify changes made while the plugin was offline (e.g., in a text editor or via git).

### Conflict Logic
- **Binary File (Mismatch)**: If hashes differ, we rename the local file to `(Conflict - Local)` to ensure no data loss.
- **Markdown File (Mismatch)**: We read the physical content and perform a `text.update()` in the CRDT. This merges the offline edits into the note's history.
- **Authoritative Deletion**: If the Loro CRDT says a node is `isDeleted()`, but the file still exists on disk, `auditDisk` will **delete the physical file** to match the swarm consensus.

---

## 2. Periodic Semantic Resolution (`resolveSemanticConflicts`)
After every remote sync session, the `ConflictResolver` is triggered to handle tree-level collisions.

### Key Strategies
- **Folder Evacuation**: If two nodes are both folders with the same name, we merge their children into a single "Winning" folder and delete the duplicate folder node.
- **File Deduplication**: If two nodes with the same name have identical hashes, one is silently deleted (CRDT level).
- **Suffix Renaming**: If two files have the same name but different content, the "Loser" (determined by Lamport clock/PeerID) is renamed to `[Filename] (Conflict - PeerName@ID)`.

---

## 3. Proactive Note Handshaking
We have transitioned from "Passive Note Loading" to "Proactive Handshaking" to solve data visibility gaps.

### Sequence Flow
When a hash mismatch is detected (or a missing note blob):
1.  **Handshake Initiation**: The `FileTransferService` calls `noteBlob.getVV()` for the local version vector.
2.  **Sync Request**: We send a `n-sync-req` to the peer who advertised the newer hash.
3.  **Delta Application**: The peer sends back a `Loro Update` (Binary Delta) containing only the missing history.
4.  **Convergence**: The local `LoroDoc` imports the update, resulting in a perfectly merged state.

```mermaid
sequenceDiagram
    participant F as FileTransferService
    participant N as NoteBlobService
    participant P as Provider (Network)
    participant B as Peer B

    Note over F,B: Proactive Handshake (MD Files)
    F->>F: Detected Hash Mismatch
    F->>N: getVV(nodeId)
    N-->>F: VersionVector (Uint8Array)
    F->>P: requestNoteSync(id, vv)
    P->>B: Broadcast (n-sync-req)
    Note right of B: Calculate Delta (Snapshot - VV)
    B-->>P: Binary Update (Delta)
    P->>N: importRemoteUpdate()
    N->>N: Merge Complete
```

## 4. Metadata & Registry Lifecycle
This diagram depicts the coordination between the three layers of Loro metadata (Tree, Vault, and Asset registries) during local file creation and remote reconciliation.

```mermaid
sequenceDiagram
    participant O as Obsidian (Local)
    participant V as VaultSyncService
    participant C as LoroCore (CRDT)
    participant B as NoteBlobService
    participant F as FileTransferService
    participant P as P2P Network (Peer B)

    Note over O, P: LOCAL CREATION FLOW
    O->>V: on('create') "Image.png"
    V->>C: tree.createNode(parent)
    V->>C: vault_registry.set(nodeId, { filename, type, peer_id, lamport })
    Note right of C: [vault_registry] populated:<br/>filename: "Image.png"<br/>type: "file"<br/>peer_id: "local-id"<br/>lamport: Date.now()
    
    O->>B: readBinary("Image.png")
    B->>B: computeHash(data)
    B-->>V: returns "abc-123"
    V->>C: vault_registry.set(nodeId, { ..., hash: "abc-123" })
    Note right of C: [vault_registry] updated:<br/>hash: "abc-123"
    
    V->>C: asset_registry.set("abc-123", { hash: "abc-123", size, type })
    Note right of C: [asset_registry] populated:<br/>hash: "abc-123"<br/>size: 1024KB<br/>type: "image/png"
    
    C->>P: P2P Broadcast: doc.export(update)

    Note over O, P: REMOTE RECONCILIATION FLOW (Peer A receives from Peer B)
    P->>C: doc.import(remote_update)
    Note right of C: Tree, Vault Registry, and Asset Registry<br/>are merged automatically by CRDT.
    
    C->>F: doc.subscribe(change_event)
    F->>F: debouncedReconcile()
    
    F->>F: reconciler.reconcile(tree_roots)
    rect rgb(200, 230, 255)
        Note right of F: RECONCILE LOOP:
        F->>C: get nodeId from tree node
        F->>C: vault_registry.get(nodeId) -> returns hash "abc-123"
        F->>F: check if "Image.png" exists on disk
        F->>F: IF missing, add "abc-123" to missingHashes
    end
    
    F->>C: asset_registry.get("abc-123")
    Note right of C: Returns { size, type } if Peer B shared it.
    
    F->>F: AssetProber.broadcastProbe("abc-123")
    P-->>F: ProbeResponse: "I have abc-123"
    F->>F: queueDownload("Image.png", "abc-123")
```

## Summary of Reconciliation Points
| Hook | Logic | Frequency |
| :--- | :--- | :--- |
| **Plugin Load** | `auditDisk()` | Once per Obsidian restart |
| **Remote Update** | `resolveSemanticConflicts()` | After every metadata sync session |
| **Hash Mismatch** | Proactive Handshake | On discovery of newer content |
| **Local Save** | `scheduleRegistrySave()` | Debounced 5s after every modification |
| **Loro Handshake** | `debouncedReconcile(true)` | After metadata exchange completes |

