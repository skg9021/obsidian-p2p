# Sync Strategy Analysis: Current vs. Production-Grade

This document evaluates the current P2P sync implementation against the proposed "Production-Grade" strategy, highlighting implementation logic, missing features, and their specific benefits.

## Layer 1: Identity & Metadata (The CRDT Layer)

| Feature | Current Implementation | Proposed Strategy | Status | Benefit |
| :--- | :--- | :--- | :--- | :--- |
| **Unified Identity** | Split: `LoroTree` for MD files, `LoroMap` for assets. | Every file (text/binary) is a "File Object" with UUID + Hash. | ⚠️ **Partial** | **Atomic Sync**: Prevents mismatch between content and metadata across different sync engines. |
| **Identity Mechanism** | Path-based + Loro internal ID. | UUID + SHA-256 Content Hash. | ⚠️ **Partial** | **Smart Moves**: Allows tracing a file across renames in the OS without re-reading or re-uploading content. |
| **Text Content** | Synced directly in CRDT (`LoroText`). | Synced in CRDT (Mergeable). | ✅ **Matched** | **Real-time Collaboration**: Native Loro support for high-performance merging. |
| **Binary Conflicts** | Filename collision avoidance (renaming). | "Version Stacking" or "Conflicted Copy" logic. | ⚠️ **Basic** | **Data Integrity**: Ensures concurrent binary edits aren't lost through simple overwriting. |

> [!NOTE]
> **Binary Conflicts Status**: Currently implemented as basic rename logic (e.g., `note (Conflict 1).png`) in `loro.service.ts`. It lacks "Version Stacking" where both versions are preserved in the CRDT history graph for user selection.
>
> **Identity Mechanism Status**: "Partial" because while we use Content Hashes for assets, the "File Object" metadata is not unified into a single CRDT-managed unit across all file types.

---

## Layer 2: Binary Blob Store (The CAS Layer)

| Feature | Current Implementation | Proposed Strategy | Status | Benefit |
| :--- | :--- | :--- | :--- | :--- |
| **Storage Strategy** | Directly in Vault + S3 `${hash}` keys. | Hidden local `.blobs/` folder named by hash. | ❌ **Gap** | **Decoupled Vault**: Keeps the user's vault clean of sync-managed metadata and prevents accidental external deletion. |
| **Deduplication** | S3-side dedup only. Local files are duplicated. | Local CAS deduplication across the vault. | ❌ **Gap** | **Disk Space Efficiency**: Storing one physical file even if it's referenced in 10 different notes or folders. |
| **Offloading** | Binary files use side-pipe. MD content is in-CRDT. | Keep CRDT tiny by offloading *all* blobs to CAS. | ⚠️ **Partial** | **Performance**: Syncing the "state machine" (metadata) is near-instant, while heavy bytes follow in background. |

> [!TIP]
> **Local CAS Benefits**: Implementing a hidden `.blobs` folder is the primary requirement for local deduplication. Currently, if a user copies an image to 5 folders, the plugin stores 5 copies, leading to redundant local writes and storage.
>
> **Offloading Status**: "Partial" because while large binary files are offloaded, Markdown text is still synced within the main Loro Doc updates. Transforming text into blobs for large notes would further optimize performance.

---

## Layer 3: Lifecycle & Garbage Collection

| Feature | Current Implementation | Proposed Strategy | Status | Benefit |
| :--- | :--- | :--- | :--- | :--- |
| **Cleanup Logic** | `scrubOrphanedAssets` (Regex-based scan). | Reference Counting in CRDT metadata. | ⚠️ **Basic** | **Reliability**: Guarantees that assets are only deleted when truly unreferenced by any note. |
| **History Pruning** | No pruning (Latest only in S3). | 30-day prune / Version-limited pruning. | ❌ **Gap** | **Sustainability**: Prevents infinite storage growth from historical binary snapshots. |

---

## Layer 4: UX & Mobile Optimization

| Feature | Current Implementation | Proposed Strategy | Status | Benefit |
| :--- | :--- | :--- | :--- | :--- |
| **Shallow Sync** | Full sync of MD + Auto-download of assets. | 100% Metadata sync, 0% Blob sync (Lazy). | ❌ **Gap** | **Bandwidth Saving**: Critical for mobile users or vaults with gigabytes of attachments. |
| **Placeholders** | None (File either exists or is missing). | "Grayed out" UI / "Download" icons. | ❌ **Gap** | **Seamless UX**: Users see their files immediately without waiting for downloads. |
| **Prioritization** | No explicit queue. | Text > Metadata > Binary chunks. | ❌ **Gap** | **Speed Perception**: Core note text updates appear instantly even during heavy background sync. |

---

## Layer 5: The "Watchdog" Reconciliation

| Feature | Current Implementation | Proposed Strategy | Status | Benefit |
| :--- | :--- | :--- | :--- | :--- |
| **Move Detection** | `Delete` + `Create` (Re-uploads file). | Update `path` in CRDT without re-uploading. | ❌ **Gap** | **Bandwidth Efficiency**: Resolves vault reorganization in seconds without data re-transfers. |
| **Integrity Checks** | None. | Periodic scan (Local Disk vs. CRDT Hash). | ❌ **Gap** | **Consistency**: Auto-corrects corruption caused by external tools (e.g., Dropbox conflicts). |

---

## Recommended Roadmap

1.  **Refactor `FileTransferService`**: Unify the `file-registry` to include all files.
2.  **Stable IDs**: Introduce a `uuid` field for every vault entry in `LoroTree`.
3.  **Local CAS**: Create the `.p2p/blobs` hidden directory and move large asset storage there.
4.  **UI Placeholders**: Modify the Markdown renderer to show placeholders for assets not yet present in the local CAS.
