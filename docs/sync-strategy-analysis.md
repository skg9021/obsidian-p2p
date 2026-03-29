# Sync Strategy Analysis: Current vs. Production-Grade

This document analyzes the gap between the current P2P sync implementation and a production-grade, local-first sync engine strategy for Obsidian.

## 1. Identity & Metadata (The CRDT Layer)

**Challenge**: CRDT mismatch and identity loss during renames.

### Current State
-   **Split Logic**: Markdown files are handled by `LoroTree` (directly syncing text via `LoroText`), while non-markdown files are tracked in a `LoroMap` called `file-registry`.
-   **Identity**: Primary identity is currently `path`. Renaming a file triggers a `delete` then `create` event, losing historical continuity and forcing re-uploads.

### Strategy Implementation Gaps
-   **UUID-First Identity**: We should assign a persistent UUID to every file (stable across renames).
-   **Unified File Objects**: Both text and binary files should be represented as "File Objects" in the CRDT with metadata: `{id, path, size, hash, lastModified}`.
-   **Version Stacking**: Binary conflict resolution currently relies on basic path disambiguation. It should allow "Conflicted Copy" renaming or stacking versions in the history graph.

---

## 2. Binary Blob Store (The CAS Layer)

**Challenge**: Storage overhead and redundant transfers.

### Current State
-   **CAS Principle**: S3-side storage already uses SHA-256 content hashes as keys for deduplication.
-   **Local Storage**: Files live directly in the Obsidian Vault. If the same image is used in multiple locations, it is duplicated on disk.

### Strategy Implementation Gaps
-   **Local hidden `.blobs/` Store**: Implement a hidden content-addressable storage (CAS) locally. 
-   **Local Deduplication**: Multiple notes should point to a single physical blob in `.blobs/`.
-   **Offloading**: Keep the Loro Doc extremely small by offloading *all* large binary data to separate WebRTC/S3 pipes immediately.

---

## 3. Lifecycle & Garbage Collection

**Challenge**: History bloat and orphaned assets.

### Current State
-   **Cleanup**: `scrubOrphanedAssets` uses regex to find hashes in markdown text. This is fragile and doesn't account for complex linking or non-markdown references.

### Strategy Implementation Gaps
-   **Reference Counting**: Add a `refCount` field to the metadata entry for each hash. When the count hits zero, the blob is eligible for garbage collection.
-   **Snapshot Pruning**: Implement a 30-day "Binary History" window. Old blobs should be pruned from the storage layer while keeping only the tiny CRDT metadata history.

---

## 4. UX & Mobile Optimization

**Challenge**: Bandwidth and battery usage on mobile.

### Current State
-   **Full Sync**: The plugin currently tries to sync all discovered files as soon as they appear in the registry.

### Strategy Implementation Gaps
-   **Shallow Sync (Lazy Loading)**: On mobile, download 100% of the metadata (tiny) but 0% of blobs.
-   **Placeholders**: Non-downloaded images should show a "cloud" or "download" icon in the editor. Fetch the actual bytes only when the file is scrolled into view or clicked.
-   **Queue Prioritization**: Text changes and CRDT updates must always jump to the front of the transfer queue, with large binaries syncing in the background.

---

## 5. The "Watchdog" Reconciliation

**Challenge**: External file system changes and corruption.

### Current State
-   **Watcher**: Relies on standard Obsidian vault events (`modify`, `create`, `delete`).

### Strategy Implementation Gaps
-   **Smart Move Detection**: When an external tool moves a file, the watcher should detect that the content hash matches an existing entry and simply update the `path` field in the CRDT, avoiding a file re-transfer.
-   **Integrity Checks**: Periodically scan the disk to ensure local file hashes match the CRDT state. If an external tool (like Dropbox or a script) corrupts a file, re-download the correct version from a peer or S3.

---

## Recommended Roadmap

1.  **Refactor `FileTransferService`**: Unify the `file-registry` to include all files.
2.  **Stable IDs**: Introduce a `uuid` field for every vault entry in `LoroTree`.
3.  **Local CAS**: Create the `.p2p/blobs` hidden directory and move large asset storage there.
4.  **UI Placeholders**: Modify the Markdown renderer to show placeholders for assets not yet present in the local CAS.


# Dump

Analyze which all items are not there in current implementation
To build a production-grade, local-first sync engine for an app like Obsidian (handling both text and binary files), the strategy must shift from "syncing files" to "syncing a state machine that points to files."

Here is the multi-layered strategy to address the challenges identified:
Layer 1: Identity & Metadata (The CRDT Layer)

Challenge Addressed: CRDT Incompatibility, LWW Lossiness, Multiple Sources of Truth.

    Content-Addressable Identity: Never identify a file by its name (e.g., image.png). Identify it by its UUID and its Content Hash (SHA-256).

    The Metadata Entry: Use Y.js or Loro to sync a "File Object" instead of the file itself.
    code JSON

    {
      "id": "uuid-123",
      "path": "folder/notes.pdf",
      "size": 1024000,
      "hash": "sha256-abcdef...",
      "lastModified": 1711567800
    }

    Conflict Resolution: When two people edit the same file, the CRDT sees a conflict in the hash field.

        Text files: Merge the content.

        Binary files: If the hashes differ, the system triggers a "Conflicted Copy" logic (renaming the older one) or "Version Stacking" (keeping both versions in the history graph, allowing the user to pick later).

Layer 2: Binary Blob Store (The CAS Layer)

Challenge Addressed: Storage Costs, Deduplication, Resource Usage.

    Content-Addressable Storage (CAS): Store files in a local hidden folder (or S3) named by their hash (e.g., .blobs/sha256-abc...).

    Deduplication: If a user copies Logo.png into five different notes, the CRDT creates five metadata entries, but the CAS only stores one physical file. This drastically reduces storage costs.

    Offloading Blobs: Keep the CRDT database (metadata) small so it syncs instantly. Transfer the actual Blobs through a separate, lower-priority pipe (HTTP/S3 or WebRTC chunks).

Layer 3: Lifecycle & Garbage Collection

Challenge Addressed: History Bloat, Orphaned Files.

    Reference Counting: The system maintains a counter for every hash. When the count hits zero (meaning no notes reference that image anymore), the file is marked for deletion.

    Snapshot Pruning: To prevent "History Bloat," the system should keep the full binary history for a limited time (e.g., 30 days) or a limited number of versions, then prune the old blobs from the server while keeping the small CRDT metadata.

Layer 4: UX & Mobile Optimization

Challenge Addressed: Mobile Bandwidth, Startup Speed.

    Lazy Loading (Shallow Sync): On mobile, the system downloads 100% of the CRDT metadata (tiny) but 0% of the Blobs.

    Placeholders: The user sees the file in their note, but it is "grayed out" or shows a "Download" icon. The full bytes are only fetched when the file is opened or the user scrolls it into view.

    Prioritization: Text updates always jump to the front of the queue. Images and PDFs sync in the background when the device is on Wi-Fi and charging.

Layer 5: The "Watchdog" Reconciliation

Challenge Addressed: Interoperability Friction (Competing Sync Engines).

    File System Events: Use a robust file watcher (like fsevents). When a user moves a file in the OS folder, the Watchdog detects the move and updates the path field in the CRDT metadata without re-uploading the whole file.

    Integrity Checks: Periodically scan the disk to ensure the local files match the CRDT hashes. If a file is corrupted by an external tool (like Dropbox), the system uses the Hash to re-download the correct version from the Relay server.
