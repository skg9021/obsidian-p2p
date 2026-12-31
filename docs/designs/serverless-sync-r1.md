# Serverless Sync R1: Bucket Sync and Correct Merges for One Person's Devices

*   **Author:** skg9021
*   **Status:** Implemented (R1 pending manual E2E verification)
*   **Date:** 2026-12-16 (Updated 2026-12-24 to reflect implemented R1 behavior)
*   **Predecessors:** [serverless-sync-concepts-brief.md](serverless-sync-concepts-brief.md) (frozen; its Key Decisions win), [serverless-sync-design.md](serverless-sync-design.md) (frozen high-level design)
*   **Scope:** Release R1 = milestones M0–M3 of the brief's build plan. R2 (M4–M7: member list, collaboration, owner verification, deletion) and R3 (M8–M9: live layer, Nostr wake-up doorbell, orphan rescue) get separate design docs.
*   **Superseded / extended by R2:** See [serverless-sync-r2.md](serverless-sync-r2.md) (M4–M7). R2 resolves R1's D3, D8, and D11 deferrals, stops writing `mirror/` (D17, superseding R1 G7), and redefines the envelope, settings, and QR formats in place (D24); unpublished R1 development vaults must be recreated.

--------------------------------------------------------------------------------

## Overview

R1 replaces the plugin's current sync engine with one that lets **one person** use the same vault on several devices (typically desktop + phone). It costs \$0 and needs no server. After R1:

*   Every device merges changes itself with Loro (one Loro doc per note, plus one vault doc for the file tree). The plugin never creates a conflict file.
*   Devices exchange changes only through an S3-compatible bucket the user owns (Backblaze B2 free tier is the reference provider). Each device writes create-only update batches and manifests under its own prefix (`updates/<deviceId>/`, `snapshots/manifest/<deviceId>/`) and content-addressed objects under shared `snapshots/docs/` and `blobs/` prefixes, never deleting any bucket object.
*   A new device starts from cumulative per-note snapshots plus a short tail of recent updates, not by replaying all history.
*   A newly linked device downloads only the file tree at first. Note and attachment content is fetched **on demand**, when the user opens the file (D2). Files whose content has not been fetched yet appear on disk as read-only placeholder files.
*   A plain-markdown projection of the vault (`mirror/`) sits in the bucket (the one prefix where overwrites are allowed), so the backup can be read without the plugin.
*   Edits made to fetched `.md` files on disk while Obsidian is closed (by the user or by an agent) are merged in at the next launch without overwriting remote changes.

R1 targets **minutes, not seconds**: phone ↔ desktop changes arrive within about 2 minutes (≤ 130 s). The live layer (WebRTC, Nostr, LAN) is switched off in R1 and returns in R3 on top of the same update format.

## The Problem

The current plugin fails to deliver reliable single-user backup and asynchronous phone ↔ desktop sync:

1.  **Backups depend on one device being online (backup goal partially met).** Only the elected leader uploads, by overwriting one shared snapshot on a timer ([s3-sync.service.ts](../../src/adapters/storage/s3-sync.service.ts#L210-L215)). If no leader is online, nothing is backed up. If two devices both think they are leader, they overwrite each other's snapshot. The snapshot is a Loro binary, so it cannot be read without the plugin.
2.  **Phone and desktop cannot sync unless both are online at the same time (cross-device sync goal not met).** Sync is peer-to-peer. Mobile operating systems suspend WebRTC/MQTT in the background, so the phone only syncs while both apps are open, unless the optional Firebase/Upstash mailbox is configured.
3.  **The plugin creates conflict files.** When two devices create the same path (for example, the same daily note made offline on phone and laptop), [conflict-resolver.ts](../../src/core/engine/conflict-resolver.ts#L147-L158) renames one to `"<name> (Conflict - <peer>)"`. The resolver writes this rename **into the shared CRDT**. Every device runs the resolver, and each device's "repair" syncs to the others, which can loop. The existing reset command is a symptom of this.
4.  **Disk edits silently revert remote changes.** When a file changed on disk, the reconciler compares mtimes and, if the disk is newer, calls `setText(diskContent)` against the current CRDT head ([vault-reconciler.service.ts](../../src/core/reconciler/vault-reconciler.service.ts#L694-L712)). If remote changes were imported after the file was last written, this diff deletes them. That is data loss, not a merge. It hits agents editing files while Obsidian is closed, and anyone editing in another app.
5.  **Too many moving parts to test.** Five transports (LAN server, WebRTC, MQTT, Firebase/Upstash mailbox, S3) plus leader election. `src/core` imports `obsidian` in 9 files, so none of the merge logic can be tested in Node, which is why there is no multi-device test harness today.

**Proposed solution (R1):** Remove leader election, the mailbox, and the overwritten snapshot. Replace them with a bucket where sync objects are create-only, a pure tree-view layer that computes disk paths from synced state without writing repairs back, and a disk bridge that merges disk edits against a stored base instead of the CRDT head. First, build a Node-runnable core and a simulated multi-device harness, so every merge rule is verified by property tests rather than manual testing on two phones.

## Goals

*   **G1 — Durable backup without a leader.** Every edit made on any device is uploaded to the bucket within ≤ 70 s while the app is in the foreground with a network connection (10 s after the last keystroke, at most 60 s during continuous typing, plus once when the app goes to background). No single device has to be online for another device's edits to be backed up.
*   **G2 — Same vault on phone and desktop, merged automatically.** With both devices on the same bucket, an edit on one appears on the other within about 2 minutes (≤ 130 s: one upload cadence + one 60 s poll), including when the other device was asleep or off at the time of the edit. Concurrent offline edits to the same note merge at character level.
*   **G3 — No conflict files.** Concurrent edits, same-path creates, delete vs edit, and rename vs rename never create a conflict file or split one note into a second file, and never lose text. When two distinct notes end up at the same path, both remain visible on disk using a view-only `Name (2).ext` suffix without creating a conflict file or writing renames into the CRDT. Merge behaviour follows rules A1–A5:
    *   **A1 (Pure view, no CRDT repairs):** Disk paths and collision suffixes are computed purely from synced state and never written back into the CRDT.
    *   **A2 (Deterministic same-path create):** Creating the same path offline derives the same `docId` and merges initial content deterministically without creating a duplicate file.
    *   **A3 (Edit beats delete):** Editing a note concurrently with deleting it restores the note on all devices.
    *   **A4 (Deterministic name-collision display):** Distinct notes at the same case-folded path receive a deterministic view-only `Name (2).ext` suffix until one is renamed.
    *   **A5 (Exact-hash external rename detection):** External moves/renames outside Obsidian preserve `docId` and history when a single disappeared file matches a single appeared file by exact content hash.
*   **G4 — Disk edits merge, never revert.** An edit made on disk to a fetched file (while Obsidian runs or while it is closed) is merged against the content last written to or read from that file (the stored base), so it never removes remote changes imported in the meantime. An unfetched placeholder is strictly read-only for sync: placeholders are never read into the CRDT or merged.
*   **G5 — Nothing is lost when a phone is killed.** Each local change is saved to a local outbox (IndexedDB) before upload and removed only after the bucket confirms the write. A device killed mid-edit uploads the pending changes at next launch.
*   **G6 — Fast setup of a new device, content on demand.** A fresh device downloads the cumulative manifests, the vault doc snapshot (file tree + registry), and the vault doc update tail, then shows the full file tree. It downloads a note's snapshot plus only the relevant update tail when the note is opened, and an attachment's blob only when it is opened or embedded in an opened note. It never downloads the full history of update files.
*   **G7 — Readable backup.** `mirror/` in the bucket holds a plain `.md` copy of every compacted note, matching the latest manifest.
*   **G8 — Failures are visible, including on phones.** The status bar shows "Backed up N s ago / N changes not backed up", bucket errors appear as notices, a "Check bucket" command reports permission/versioning/lifecycle status, and "Export diagnostics" writes a redacted local log buffer (note text and file names replaced by hashes) to a file.
*   **G9 — A testable core.** `src/core` has no `obsidian` imports (enforced by ESLint and a Node smoke test in CI). A simulated harness runs 3+ devices against an in-memory bucket with dropped, reordered, duplicated, and crashed operations and checks that all devices end with identical content hashes.

## Non-Goals

*   **Collaboration with other people.** The signed member list, invites, per-person bucket keys, peer-ID ownership enforcement, quarantine, authors in history, and Remove are R2 (M4–M5). In R1, every device belongs to one person.
*   **Deleting anything from the bucket.** No garbage collection, no cleanup of old update files, snapshots, or stale mirror paths, and no lifecycle-driven purge. R1 never deletes bucket objects (and only overwrites under `mirror/`). Verified deletion is R2 (M6–M7). Consequence: bucket usage grows by ~20–90 MB per device per 6 months until R2 ships.
*   **Owner verification of snapshots.** In R1, a new device trusts any manifest written by one of the same person's devices. Owner countersigning is M6 (R2).
*   **Seconds-level sync and any live transport.** WebRTC, Nostr signaling, the LAN server, cursors, and presence are switched off in R1 and return in R3 (M8). This includes P2P attachment transfer: attachments travel only through the bucket.
*   **Doorbell and orphan rescue.** R3 (M9). A "doorbell" is an R3 Nostr wake-up signal that triggers an immediate bucket poll when another device uploads. In R1 a device uploads only its own changes; without a live layer, a device holds no remote changes that are not already in the bucket.
*   **A complete vault on disk on every device.** With on-demand content, a device holds only the files the user has opened (unless `Keep full copy` is enabled). Obsidian search, backlinks, graph, tags, and plugins such as Dataview see only fetched files. This knowingly departs from the brief's Ideal Final Result ("every device's vault folder is always the correct, fully merged plain-markdown vault") for devices that have not fetched everything.
*   **Migration from the current design.** There are no existing users. R1 is a clean break: no data or settings migration code, old bucket layouts are ignored. Every enveloped bucket object carries a format header from day one so later releases can evolve the format.
*   **Encryption of bucket contents.** Deferred to Phase 2 (after R1–R3). R1 objects are signed but stored in plaintext, and `mirror/` is plaintext.
*   **A headless runner or agent API.** Later. R1 only guarantees the core can run in Node (needed for the harness anyway).
*   **Paid infrastructure or any hosted sync server.** Never.
*   **Per-folder permissions.** Never in this series.

## Open Questions

*   **Background pre-fetch for offline use.** Opening an unfetched file while offline shows the placeholder. Whether R1 pre-fetches recently changed or recently opened files in the background (short of `Keep full copy`) is open. Default if undecided: no pre-fetch in R1.

## Key Decisions (2026-12-16)

| # | Decision |
|---|---|
| D1 | Scope of this doc is R1 (M0–M3). R2 and R3 get separate docs. |
| D2 | A newly linked device fetches note and attachment content on demand. |
| D3 | R1 trust: self-proving device IDs only (`deviceId` = hash of the device's public key). No device list, member log, `peerClaims`, or quarantine in R1; those stay in M4 (R2) and build on top of self-proving IDs. R1 is an internal development milestone and is not published to users until R2 lands. |
| D4 | Unfetched files appear as read-only placeholder files on disk, for notes and attachments. |
| D5 | Per-device `Keep full copy` setting, off by default on every platform. |
| D6 | A manual `Free up space` command turns chosen files back into placeholders, only after confirming their local changes are no longer in the outbox. No automatic eviction. |
| D7 | A device discards incoming update *payloads* for notes it has not fetched, while persisting a tiny local inverted index (`docId → [(deviceId, seq)]`) from each polled batch's header. Opening an unfetched note downloads its snapshot and only the batches that touched it (falling back to tail scanning for unindexed/new devices). |
| D8 | Sidebar in R1: History tab plus a rewritten Sync tab (backup status and download queue). The Rooms tab and legacy SyncHealth/Quarantine views are removed (Quarantine returns in R2). |
| D9 | Supersedes `serverless-sync-design.md` §5 (which kept live-layer files compiling unwired): live-layer code, including MQTT, is archived uncompiled in `archive/live-layer/`, and `mqtt`/`trystero` packages are removed in M2. R3 restores what it reuses. |
| D10 | Supersedes `serverless-sync-concepts-brief.md` §B (which kept `file-transfer.service.ts` live for P2P attachments): `file-transfer.service.ts` is archived uncompiled as reference in R1. R3 rebuilds it behind the transport-independent session. |
| D11 | Supersedes `serverless-sync-design.md` §6 (which deleted stale mirror paths during compaction): stale mirror files are not deleted until M7 (R2). `mirror/_index.json` lists the live paths. |
| D12 | R1 end-to-end latency target is about 2 minutes (≤ 130 s: ≤ 70 s upload cadence + 60 s poll). About 1 minute arrives with the R3 doorbell; this supersedes the brief's "about a minute" for R1. |

## Critical User Journeys (CUJs)

### CUJ 1: Set up the first device

*   **Given**: A vault on the desktop, a B2 account, and a bucket with versioning on.
*   **When**: The user enters the bucket endpoint, bucket name, and application key in settings, runs "Check bucket" (read-only diagnostic), and then clicks "Create vault in this bucket".
*   **Then**: "Check bucket" reports read/write/list permission, versioning state, and lifecycle state without creating vault data. "Create vault in this bucket" creates a random vault ID, writes `vault.json`, and runs a resumable initial upload (first update batch, initial cumulative manifest with per-note snapshots, and `mirror/`). The status bar shows "Backed up N s ago".

### CUJ 2: Link a phone and sync both ways

*   **Given**: CUJ 1 is done. The phone has Obsidian and the plugin installed and an empty vault folder.
*   **When**: The user shows the link QR on the desktop and scans it on the phone.
*   **Then**: The phone reads the newest manifests, downloads the vault doc snapshot and its update tail, and shows the full file tree within seconds with placeholder badges in the File Explorer, without downloading any note content. When the user opens a note, the File Explorer shows a fetching spinner while the phone downloads that note's snapshot and relevant update tail and shows it. An edit on either device to a note the phone has fetched then appears on the other within about 2 minutes (≤ 130 s) while both apps are in the foreground.

### CUJ 3: Same daily note created offline on both devices

*   **Given**: Phone and desktop are both offline. Neither has today's daily note.
*   **When**: Both create `Daily/2026-12-15.md` from the same template, then reconnect.
*   **Then**: Both devices end with one file `Daily/2026-12-15.md`. If the template content was byte-identical, it appears once. If it differed (e.g. a timestamp), both versions appear in one note in the same order on both devices, and the plugin shows a notice: `"Merged: created on 2 devices."` No conflict file exists.

### CUJ 4: Agent edits while Obsidian is closed

*   **Given**: The desktop has Obsidian closed and has fetched `Ideas.md` before (it is on disk with real content). The phone edited `Ideas.md` and the change is in the bucket. The desktop has not seen it yet.
*   **When**: An agent appends a paragraph to `Ideas.md` on the desktop disk, then the user opens Obsidian.
*   **Then**: The desktop imports the phone's change from the bucket and merges the agent's paragraph against the stored base. The final file contains both the phone's edit and the agent's paragraph. History records real commit timestamps (collating edits separated by > 2 minutes into distinct sessions, while labeling untimed deterministic genesis creates as `"Initial version"`) and marks the agent's change as `"external edit"`.

### CUJ 5: Phone killed mid-edit

*   **Given**: The phone is in the foreground with a bucket connection.
*   **When**: The user types a paragraph and iOS kills the app before the next upload.
*   **Then**: On next launch the phone finds the change in its local outbox and uploads it. The desktop receives it on its next poll.

### CUJ 6: Open a note that has not been fetched

*   **Given**: The phone was linked via CUJ 2 and has never opened `Projects/Roadmap.md`, which embeds `diagram.png`.
*   **When**: (a) The user taps `Projects/Roadmap.md` while offline, or (b) the user taps `Projects/Roadmap.md` while online.
*   **Then**: (a) Offline before ever fetching: the File Explorer retains its placeholder badge, the placeholder text (`Not downloaded yet. Open this note while online to fetch it.`) remains visible, a notice shows `"Connect to fetch."`, and nothing is written to the bucket. (b) Online: the File Explorer shows a fetching spinner badge while the snapshot and tail download, the note opens with full content, `diagram.png` downloads and renders, the placeholder badge clears, and from then on the note stays current.

### CUJ 7: Delete on one device, edit on the other

*   **Given**: Both devices have `Plan.md`.
*   **When**: The desktop deletes `Plan.md` while the phone, offline, edits it. Then the phone reconnects.
*   **Then**: `Plan.md` is restored on both devices with the phone's edit, and both show a notice: `"Plan.md was restored because it was edited on another device after being deleted."`

## Technical Plan (Architecture)

### 1. Shape of the system (G9)

R1 splits the plugin into a **core** (`src/core/`, consolidated into 5 cohesive subdirectories: `model/`, `bridge/`, `sync/`, `history/`, `testing/`) that has no `obsidian` imports and runs in Node, and **adapters** that connect the core to Obsidian and to S3. Every sync path goes through the bucket. No live transport is wired.

```mermaid
flowchart TB
    subgraph Obsidian["Obsidian adapters (src/adapters/obsidian)"]
        W["Vault watcher + file-open hook"]
        FS["Vault filesystem"]
        UI["Status bar, notices, commands, settings, link QR"]
    end
    subgraph Core["Core (src/core) - no obsidian imports"]
        M["model/: vault doc, note docs, pure tree view"]
        B["bridge/: disk bridge (3-way, placeholders, renames)"]
        C["sync/: content fetcher, outbox, uploader, poller, compactor, mirror"]
        F["sync/: envelope + verifier + device identity"]
        D["sync/: diagnostics (log buffer, backup status)"]
        H["history/: history service + collator"]
    end
    subgraph Store["ObjectStore interface"]
        S3["S3 adapter (requestUrl)"]
        MEM["In-memory store (tests, harness)"]
    end
    W --> B
    B --> M
    M --> B
    B --> FS
    W --> C
    C --> M
    M -- "local updates" --> C
    C --> F
    C --> Store
    C --> D
    M --> H
    D --> UI
```

**Data flow for a local edit:** the user edits a note → the editor writes the file → the watcher hands the change to the disk bridge → the bridge applies it to the note's Loro doc → Loro's local-update callback delivers the bytes of that local commit → the outbox stores them in IndexedDB → on flush, the uploader coalesces `lastEdit` updates into the vault doc, packs all pending outbox entries into one signed batch, and writes it to `updates/<deviceId>/<seq>` → on confirmed write, the outbox entries are deleted.

**Data flow for a remote edit:** the poller lists other devices' `updates/<deviceId>/` prefixes since the last cursor → downloads new batches → verifies each envelope → records each batch's `header.parts` doc IDs in the local inverted index (`LocalStore('meta')`) → imports parts for the vault doc and for fetched notes (D7: payloads for unfetched notes are dropped) → the tree view is recomputed → the disk bridge writes changed files and placeholders.

### 2. Vault model (A2, A3)

The model keeps today's split of **one vault doc** (reserved ID `VAULT_DOC_ID = 'vault'`) plus **one Loro doc per note**, but changes how notes are identified and how the tree records deletes.

**Doc ID (A2).** `docId = base32(sha256(vaultId ‖ 0x00 ‖ lowercase(NFC(path)) ‖ 0x00 ‖ n))[0..26]` (RFC 4648 lowercase unpadded Base32). `n` starts at 0 and increases while that ID exists **anywhere in `registry` (whether live or deleted)**. Two offline devices with the same registry pick the same `n`, so they create the same doc, while recreating a previously deleted path gets a fresh `docId` and never resurrects old deleted text. Today the note ID is the Loro tree node ID (`counter@peer`), which differs on every device; that is the root cause of the same-path conflict.

**Vault doc containers:**

| Container | Type | Content |
|---|---|---|
| `tree` | `LoroTree` | One node per file-tree entry. Node data: `{ name, docId?, kind: 'file' \| 'folder', createdLamport, createdPeer, deleted?: boolean }`. Two devices creating the same note create two tree nodes with the same `docId`; the view collapses them globally into one entry. Folders are soft-deleted by setting `deleted: true` on the folder node's data. |
| `registry` | `LoroMap<docId, LoroMap>` | Per note/binary: `{ kind: 'md' \| 'binary', blobHash?, size?, createdLamport, deleted: LoroMap<deviceId, { lamport, seenEdits: Record<deviceId, number> }>, lastEdit: LoroMap<deviceId, number> }`. |
| `devices` | `LoroMap` | Cosmetic device display profiles keyed by Loro `peerId`: `peerId → { name: string, platform: 'desktop' \| 'mobile', updatedAt: number }`. Each device writes only its own `peerId` key (no-op when unchanged) so concurrent updates never collide; never read by `computeView` or sync ordering. |

*   **Coalesced `lastEdit` (A3 without vault-doc write amplification).** `registry[docId].lastEdit` is keyed by `deviceId` (not Loro peer ID) and stores a single monotonic integer `editSeq` per device. Rather than mutating `vaultDoc` on every local keystroke/commit, `uploader.ts` increments `lastEdit[myDeviceId]` **at most once per upload batch per modified doc** right before packing the batch. This covers `mainPeer` edits, `bridgePeer` external edits, and binary `blobHash` updates uniformly, keeps at most one key per device in `vaultDoc`, and lets unfetched devices (D2) evaluate A3 accurately.
*   **Soft delete (A3).** Deleting a note does not call `tree.delete`. It writes `registry[docId].deleted[myDeviceId] = { lamport, seenEdits }`, where `seenEdits` is a snapshot of `registry[docId].lastEdit` at delete time. Because each deleting device writes its own key in `deleted`, concurrent deletes never overwrite each other.
*   **Binary files** keep today's content addressing: `blobHash` is the sha256 of the bytes, and the bytes live at `blobs/<blobHash>`.

**Note doc:** one `LoroText` named `text`, with `doc.setRecordTimestamp(true)` enabled in `NoteStore.get()` and on 3-way merge forks in `DiskBridge.mergeMarkdownToDoc()` so sidebar History displays real timestamps and collates sessions accurately. (Only `genesis.ts` keeps `setRecordTimestamp(false)` so identical offline creates produce byte-identical genesis ops for A2 deduplication; untimed genesis entries label as `"Initial version"` / `"Initial"` in History.)

**Deterministic first content (A2).** When a device creates a note from existing content (a new file, or a file found on disk), it builds the initial insert in a fresh Loro doc whose peer ID is `genesisPeer = u64(sha256("genesis" ‖ 0x00 ‖ docId ‖ 0x00 ‖ content))` (big-endian) and imports that update into the real doc. Two devices that create the same doc with byte-identical content produce byte-identical operations with the same IDs, so Loro keeps one copy. Different content produces two genesis peers, and Loro orders the two inserts by peer ID, identically on every device.

### 3. Tree view (A1, A3, A4) — a pure function

`computeView(vaultDoc, fetched: Set<docId>, previousView?) → { entries: Map<diskPath, ViewEntry>, notices: Notice[] }`. It reads the vault doc and **never writes to it** (A1). Every device computes the same view from the same state. It runs after every import and every local tree change, and the disk bridge writes the difference between the old and new view to disk.

Steps:

1.  Walk `tree`. For each node with a `docId`, look up `registry[docId]`.
2.  **Visibility (A3).** A note or binary is visible if `registry[docId].deleted` is empty, or if any `deviceId` has `lastEdit[d]` strictly greater than `max(seenEdits[d] ?? 0)` across all entries in `registry[docId].deleted` (an edit none of the deleters had seen). When a note transitions from deleted/absent in `previousView` to restored-visible (never on initial startup load when `previousView` is omitted), emit the notice: `"<name> was restored because it was edited on another device after being deleted."`
3.  **Same doc, several tree nodes (A2 counterpart).** Collapse all tree nodes sharing the same `docId` **globally across the entire tree** into one entry, even if one device moved its node to a different folder before syncing. The node with the lowest `(createdLamport, createdPeer)` supplies the canonical parent and name. When `previousView` had 1 node for `docId` and the new state has ≥ 2 nodes, emit the notice: `"Merged: created on 2 devices."`
4.  **Name collisions (A4).** Group visible entries under one parent by `lowercase(NFC(name))`. In a group with different `docId`s, the entry with the lowest `(createdLamport, createdPeer)` keeps the name and the others get `Name (2).ext`, `Name (3).ext`, in order. The suffix exists only in the view, so it disappears on every device once one note is renamed.
5.  **Folders** are visible if they contain a visible entry or were created explicitly and do not have `deleted: true`.

`ViewEntry = { diskPath, docId, kind, blobHash?, fetched: boolean }`. `fetched` comes from local state (D2) and only decides whether the bridge writes content or a placeholder.

The current `ConflictResolver` and the conflict-path code in `VaultReconciler` (which write renames and deletes into the CRDT) are deleted.

### 4. Disk bridge (G4, A5, D4)

The bridge owns all reads and writes of vault files. It keeps a **base** per path in IndexedDB (`bases` store):

```text
Base { path, docId, kind, hash /* sha256 of bytes last written or read */,
       frontier? /* note frontier at that moment, md only */,
       placeholder: boolean }
```

**CRDT → disk.** For each changed view entry: if `fetched`, write the note text or blob bytes; otherwise write the placeholder. Update the base. The write is registered with the watcher's ignore-set so it does not come back as a local edit.

**Disk → CRDT (3-way merge).** When the watcher reports a change, or at startup for files whose mtime/size changed since the last session:

1.  Read the file and hash it. If the hash equals the base hash, stop.
2.  **Strict read-only placeholders (G4):** If the base is a placeholder, stop — do not read it into the CRDT, do not upload it, and refuse to overwrite the user's modified bytes on disk during fetch; show a notice: `"<name> was not downloaded yet; edits to placeholders are not synced."` Likewise, if a newly created `.md` file has no base and contains `p2p-sync: placeholder` YAML frontmatter (e.g., from copying a placeholder on disk), ignore it so placeholder boilerplate is never uploaded as a real note.
3.  If the note's current frontier equals `base.frontier`, apply the disk text update directly against the note doc.
4.  Otherwise (remote changes arrived after the file was last written): fork the note doc at `base.frontier`. If `mainPeer` has made no commits past `base.frontier` (`fork.version().get(mainPeer) === doc.version().get(mainPeer)`), reuse `mainPeer` on the fork; otherwise assign a fresh random **bridge peer** ID to the fork (preventing counter collision with `mainPeer`). Apply the disk text update to the fork, export the fork's new ops, and import them into the main doc so Loro merges them as concurrent edits.
5.  Tag the commit with `"external edit"` when the change did not come from the Obsidian editor (detected by the editor not having the file open, or by a startup scan).

**Renames and deletes outside Obsidian (A5).** At startup and on each batch of watcher events: collect paths that disappeared and paths that are new. A new path whose hash equals exactly one disappeared path's base hash is a rename (tree move, same `docId`, history kept). If several bases match, or none, it is a soft delete (§2) plus a create. No similarity threshold.

**Placeholders (D4).**

*   **Note placeholder:** generated deterministically from the `docId`, so its bytes and hash are known in advance:

    ```markdown
    ---
    p2p-sync: placeholder
    p2p-doc: <docId>
    ---
    Not downloaded yet. Open this note while online to fetch it.
    ```

*   **Attachment placeholder:** a zero-byte file with the real name.
*   The local `bases` store is the primary source of truth for whether a file is a placeholder (so a real zero-byte attachment is never mistaken for a placeholder); the `p2p-sync: placeholder` frontmatter guard additionally protects against copied placeholders or lost IndexedDB state.
*   A placeholder is never read into the CRDT, never uploaded, and never written to `mirror/`.

### 5. Device identity (D3)

*   **Vault ID:** 128 random bits (RFC 4648 lowercase unpadded Base32), created when the first device runs "Create vault in this bucket" and stored in the plugin's `data.json` (it belongs to the vault, not to the device). Today's `vaultId` (`app.appId`) is per install and is not shared, so the link QR now carries the vault ID.
*   **Device key:** Ed25519 via `@noble/curves/ed25519`, created on first run and stored with `app.saveLocalStorage` (per device, never in the vault folder).
*   **Device ID:** `base32(sha256(publicKey))[0..16]`. A batch under `updates/<deviceId>/` is accepted only if it is signed by a key whose hash is that `deviceId` (self-proving, D3).
*   **Loro peer ID:** `mainPeer = u64(sha256("main" ‖ 0x00 ‖ publicKey))` (big-endian), derived deterministically from the device's public key. This replaces the `Math.random()` peer ID in localStorage ([loro-identity-manager.ts](../../src/core/engine/loro-identity-manager.ts#L37-L49)), removes the need to persist a separate peer ID in secure storage, and makes R2's future peer-ownership binding stateless.
*   **Cosmetic device display names:** Each device gets a human-readable Nature-themed default name split by platform series — grounded/stationary nouns on Desktop (e.g., `Amber Cedar`, `Silver Pine`) and agile/portable nouns on Mobile (e.g., `Swift Finch`, `Coral Wren`) — which the user can customize or re-roll in Settings. The name and platform (`desktop` \| `mobile`) are synced via `vaultDoc.devices[peerId]` so History displays readable names with desktop/mobile icons across all synced devices (falling back to a deterministic Nature name for unmapped/legacy peers). Display names are strictly cosmetic and never affect cryptographic identity or CRDT ordering.
*   **Deferred to R2 (D3):** `peerClaims` tracking, op-level peer-ID inspection, quarantine, and clone detection/rotation are deferred to R2 (M4), where the signed member list binds peer IDs to devices without requiring full batch history. Because device keys live in `app.saveLocalStorage` outside the vault folder, copying the vault folder does not copy the device identity.
*   **Limit (accepted for R1, D3):** Anyone with bucket credentials can create a new device ID and add edits. This is acceptable because R1 is an internal development milestone not published to users before R2's member log lands.
*   **`secretKey` is removed in R1.** Nothing uses it once the live layer is off. R3 introduces a separate vault secret for signaling.

### 6. Content on demand (D2, D5, D6, D7)

The **content fetcher** in core tracks fetched state via `LocalStore('bases')` (plus `LocalStore('meta')` for the vault doc and inverted batch index).

*   **Fetch a note:** read the merged manifest entry for the doc (§8), download `snapshots/docs/<docId>/<hash>` (if present), then determine the tail batches to download:
    *   For devices already polled by this device, consult the local inverted batch index (`LocalStore('meta', 'docBatches')`, D7) and download **only** the batches with `seq > covered[deviceId]` that listed `docId` in their `header.parts`.
    *   For any discovered device prefix absent from `covered` (or batches written before this device started polling), default `covered[deviceId] = 0` and download batches with `seq > covered[deviceId]` from that prefix.
    *   Import the parts for this doc, mark it fetched, and let the bridge replace the placeholder (only if the on-disk bytes still match the placeholder hash). No 200-batch RAM cache is kept in R1.
*   **Triggers:** Obsidian's `file-open` event on a placeholder; opening a note fetches every attachment the note embeds (from Obsidian's metadata cache, in the adapter).
*   **File Explorer indicators:** `file-explorer-badges.ts` decorates `.nav-file-title[data-path]` across all File Explorer panes with a placeholder badge (`p2p-file-placeholder`, `"Not downloaded yet"`) for unfetched files and a spinning fetching badge (`p2p-file-fetching`, `"Downloading..."`) while `core.fetch(path)` is in progress (with accessible `role="img"` tooltips), observing `layout-change`, `onLayoutReady`, `childList`, and `data-path` attribute mutations.
*   **`Keep full copy` (D5):** a background queue fetches every unfetched doc and blob, two at a time, while the app is in the foreground. Progress shows in the status bar and Sync tab.
*   **`Free up space` (D6):** for each selected note, confirm that `LocalStore('outbox')` has no pending entries for `docId` (since outbox entries are removed only after confirmed `PUT`, §9), then drop its local doc from `LocalStore('notes')` and write the placeholder. Files with pending outbox entries are listed and skipped.
*   **Fetched notes stay current:** the poller imports every batch part for fetched docs.
*   **Offline:** opening a placeholder offline leaves the placeholder text visible and shows the notice `"Connect to fetch."`

### 7. Bucket format and envelope (G1, G6, G7)

```text
<vaultId>/
  updates/<deviceId>/<seq>                     one signed batch of this device's own changes
  snapshots/docs/<docId>/<sha256>              Loro snapshot of one doc (content-addressed)
  snapshots/manifest/<deviceId>/<n>            signed cumulative manifest written by that device
  blobs/<sha256>                               attachment bytes
  mirror/<diskPath>                            plain copy of each note (overwrites allowed here only)
  mirror/_index.json                           live mirror paths at the last compaction (overwritten)
  vault.json                                   { formatVersion, vaultId, createdAt } written once
```

`<seq>` and `<n>` are zero-padded to 12 digits so keys sort lexicographically and `StartAfter` works. Objects under `updates/` and `snapshots/` are enveloped; `blobs/`, `mirror/`, and `vault.json` are not. `vault.json` is written create-only by "Create vault in this bucket" and read by "Check bucket" and link-QR onboarding to confirm vault existence.

**Envelope contract:** Every enveloped object carries magic bytes (`"OP2P"`), an envelope version, a msgpack header (`kind`, `formatVersion`, `minReaderVersion`, `pluginVersion`, `loroVersion`, `encrypted: false`, `vaultId`, `deviceId`, `publicKey`, `seq?`, `createdAt`, and for batches `parts: { docId, offset, length }[]`), the binary payload, and an Ed25519 signature covering `magic..payload`. Exact byte widths and field types are pinned in Detailed Implementation Plan Item 8.

A reader that sees `minReaderVersion` above its own version enters **read-only mode**: it imports nothing it cannot parse, never compacts, never writes a manifest, and shows `"Update the plugin to keep syncing."`

**Write semantics.** All writes outside `mirror/` are create-only (`If-None-Match: *`). No upfront `.probe` object is written; if the provider returns `501` or `400` rejecting `If-None-Match: *` on a real upload, the uploader falls back lazily to `HEAD` before `PUT`, caches `conditionalPut: false` in `LocalStore('meta')`, and surfaces it in "Check bucket". On `412 Precondition Failed`, the uploader relists its own prefix and retries with the next `seq`. Writes under `mirror/` use plain `PUT` (overwrites allowed, eventually consistent if two devices compact concurrently).

**Next `seq`** = max(local high-water mark in `LocalStore('meta')`, highest key from listing its own prefix once at startup) + 1. Listing at startup covers the case where iOS cleared IndexedDB.

### 8. Durable layer: upload, poll, catch-up, compaction (G1, G2, G6, G7)

**Upload cadence:** write 10 s after the last edit, at most once per 60 s during continuous typing, and once when the app goes to the background (≤ 70 s worst-case while typing). Right before packing a batch, the uploader increments `vaultDoc.registry[docId].lastEdit[myDeviceId]` once per modified doc in the batch, uploads any referenced binary blobs (`PUT blobs/<sha256>`, create-only, skip if `head` is true), and packs all pending outbox entries into one signed batch.

**Poll:** while the app is in the foreground, every 60 s (configurable; 90 s recommended for 3-device B2 free-tier accounts) plus on launch and resume:

1.  **Device-prefix discovery** (`ListObjectsV2(prefix=updates/, delimiter=/)`) runs on launch, resume, manual "Sync now", and every 15 minutes (~32 calls/day) rather than on every poll tick.
2.  For each **other** device prefix (a device does not poll its own prefix), `ListObjectsV2(prefix=updates/<deviceId>/, StartAfter=<last key seen>)`.
3.  Download, verify (`minReaderVersion`, `deviceId == hash(publicKey)`, Ed25519 signature), record each batch's `header.parts` doc IDs in the local inverted batch index (`LocalStore('meta', 'docBatches')`), import vault-doc parts and parts for fetched notes, and drop unfetched note payloads (D7).

**Cumulative Manifest:**

```text
manifest payload = {
  docs: { [docId]: { snapshot: sha256, vv: VersionVector, covered: { [deviceId]: seq } } }
}
```

Every manifest is **cumulative**: it carries forward all known doc entries from the previous merged manifest, updates snapshots for docs this device compacted, and advances `covered[deviceId]` on unchanged/unfetched entries whenever the compactor has verified from polled `header.parts` that no batch up to `seq` modified that doc. The vault doc (`VAULT_DOC_ID = 'vault'`) is always included.

**Merged manifest view.** Readers list `snapshots/manifest/<deviceId>/` for every device, take the newest manifest per device, and merge per doc. For each doc, if one entry's `vv` dominates the other's, take it. If two entries are concurrent, keep both snapshots and import both (Loro merges them), computing the tail `covered` vector as the per-device **minimum** across the concurrent entries (treating missing devices as `0`).

**Catch-up of a fresh device (G6):** merged manifest → vault doc snapshot(s) → vault doc tail batches → compute view → write placeholders for every file (D4). Notes are fetched on demand (§6).

**Compaction (no deletion in R1):**

*   **Who:** any device, for the docs it holds current (fetched, imported up to the latest listed batch, and with no pending outbox entries). The vault doc is held current by every device.
*   **When:** automatically when more than 200 batches have built up since the newest manifest entry for the vault doc, or once a day, while in the foreground on Wi-Fi (or on desktop); **or manually** via the `"Compact now"` command or Sync tab button (`core.compactNow()`), which flushes pending outbox entries first (aborting with `'upload-failed'` if upload fails) and runs a forced compaction pass while still respecting read-only mode and the outbox-empty precondition.
*   **How:** compact docs sequentially one at a time (to bound mobile WASM memory): export snapshot, `PUT snapshots/docs/<docId>/<sha256>` (create-only, skip if `exists`), then write the cumulative manifest **last** (with `If-None-Match: *` retry on `<n>`).
*   Nothing is deleted. Old batches and snapshots stay until R2 (M7).

**Mirror (G7, D11):** after a successful manifest write, the compacting device writes `mirror/<diskPath>` (plain `PUT`, overwrites allowed) for every compacted note whose text changed, using the view's disk path, and rewrites `mirror/_index.json` with the current list of live mirror paths. Placeholders are never mirrored. Stale mirror paths remain until R2 (M7).

### 9. Outbox (G5)

IndexedDB store `outbox`: `{ id, docId, bytes, blobHash?, blobBytes?, createdAt }`. Each local-update callback appends one entry **before** the edit is acknowledged as saved. For new/updated binary files, the disk bridge stages `{ blobHash, blobBytes }` alongside the vault-doc outbox entry so uploads survive even if the file is later changed or removed on disk. The uploader reads all entries, uploads any staged blobs first, builds one batch, uploads it, and deletes those entries only after the `PUT` succeeds. At startup, a non-empty outbox triggers an immediate upload. Because the outbox holds only local updates, a device never re-uploads changes it received from other devices.

### 10. Diagnostics and status (G8)

*   **Backup status:** `lastConfirmedUploadAt` and `outbox.count` → status bar `"Backed up 40 s ago"` / `"3 changes not backed up"`. A persistent warning appears when the oldest outbox entry is more than 10 minutes old while online.
*   **Bucket errors & invalid batches:** each failed request or signature-verification failure produces a notice with the operation/reason and HTTP status, rate-limited to one per minute per kind, and is recorded in the diagnostics log buffer. Invalid batches are skipped (persistent Quarantine returns in R2 with the member list).
*   **"Check bucket" command:** tests list, get, and `vault.json` read; reports conditional-put support (from cached lazy state), versioning, and lifecycle settings where the provider exposes them (B2 does) as pass/fail/unknown without writing probe objects.
*   **Log buffer:** a ring buffer of the last 5,000 log lines in memory, flushed to IndexedDB (`logs`) every 30 s. `"Export diagnostics"` writes it, with any `path`, `name`, or `text` field (recursively) replaced by an 8-hex-character sha256 prefix, plus device ID, versions, outbox count, and last poll result, to `p2p-diagnostics-<timestamp>.json` in the vault root.

### 11. Core boundary (G9)

*   `src/core/**` must not import `obsidian`, `svelte`, `src/adapters/**`, `src/ui/**`, `src/utils/logger.ts`, or `src/settings*.ts`. Enforced by an ESLint `no-restricted-imports` rule and a CI step.
*   A Node smoke test imports `src/core/index.ts` in plain Node (no `obsidian` mock) and verifies core execution without Obsidian types or runtime.
*   Platform needs are injected through interfaces in `src/core/ports.ts`: `ObjectStore`, `LocalStore`, `DiskPort`, `SecureStore`, `PlatformEnv`, `EditorPort`, `Clock`, `Random`, `Logger`.

### 12. Simulation harness (M0)

`tests/sim/` runs N simulated devices, each with its own core instance, an in-memory `LocalStore`, and a `DiskPort` backed by a Map, all sharing one in-memory `ObjectStore`. A seeded scheduler injects faults: dropped requests, reordered and duplicated list results, delayed visibility of new objects, crashes between outbox write and upload, and crashes between snapshot upload and manifest write. Exit check: after quiescence, every device's view and every fetched note have identical content hashes, there are no files matching `(Conflict`, and no text typed by any device is missing. Property tests (`fast-check`) generate random sequences of creates, edits, renames, deletes, external disk edits, fetches, and `Free up space`.

### 13. What R1 removes, archives, or keeps

| Category | Files | Reason |
|---|---|---|
| **Deleted (M2)** | `conflict-resolver.ts`, `leader-election.service.ts`, `sync-orchestrator.ts`, `s3-sync.service.ts`, `s3-fallback.service.ts`, `mailbox-sync-orchestrator.ts`, `firebase-sync.service.ts`, `upstash-redis-sync.service.ts`, `redis-transport.ts`, `config-sharing.service.ts`, `security.ts`, `mailbox-backend.interface.ts`, `src/utils/lru-cache.ts`, `SyncTab.svelte`, `HistoryTab.svelte` | Replaced by the new model, depend on `secretKey`/old protocol, violate core boundary (`lru-cache.ts`), or are unused placeholders (`SyncTab`/`HistoryTab`). Git keeps the history. |
| **Archived (M2)** (moved to `archive/live-layer/` at the repo root, outside `src/`, so neither `tsc` nor esbuild sees them) | Trystero adapters, `trystero-local-strategy.ts`, `local-server.service.ts`, `local-network-host-election.service.ts`, `lan-discovery.service.ts`, `webrtc.service.ts`, `mqtt.service.ts`, `mqtt-patched.ts`, `network-manager.service.ts`, `file-transfer.service.ts`, `chunk-engine.service.ts`, `asset-prober.service.ts`, `presence.service.ts`, `cursor-extension.ts` | Needed again in R3 (M8) as reference code. They import modules R1 deletes, so keeping them compiling would keep the old protocol alive. R3 restores what it reuses; MQTT stays archived permanently. |
| **Rewritten** | `loro-core.ts`, `doc-repository.service.ts`, `vault-reconciler.service.ts` → `disk-bridge.ts`, `loro-identity-manager.ts` → `device-identity.ts`, `tree-index.service.ts` → `tree-view.ts`, `indexed-db.provider.ts` (5 stores), `bootstrapper.ts`, `main.ts`, `settings.ts` | New model and boundary. |
| **Kept** | History view and collator (with `HistoryItem` moved into `src/core/history/` and `Logger` port injected), `logger.ts` (gains the buffer), `obsidian-http-handler.ts` (used by the S3 adapter), `vault-filter.ts` | Still valid. |

## Alternatives Considered

### Alternatives for the whole system

#### Alternative A: Self-hosted LiveSync on Backblaze B2

*   **Pros**: Ready-made, \$0 with B2, established codebase.
*   **Cons**: Merges line by line and falls back to manual conflict resolution when edits overlap. Agents only merge while Obsidian runs.
*   **Reason for Rejection**: Violates G3 (no conflict files or manual conflict resolution) and G4 (offline disk edits by external tools).

#### Alternative B: Remotely Save, Syncthing, or Obsidian Git

*   **Pros**: \$0 (except Syncthing on iOS), files stay plain markdown on disk.
*   **Cons**: Newer-file-wins, `.sync-conflict` files, or manual Git merge conflicts. The iOS Syncthing client is paid.
*   **Reason for Rejection**: Newer-file-wins loses concurrent edits, and conflict files / manual merges violate G3.

#### Alternative C: Relay.md or Peerdraft

*   **Pros**: CRDT-based, merges without conflicts.
*   **Cons**: Depend on hosted third-party servers.
*   **Reason for Rejection**: Violates the \$0 / no hosted sync server constraint.

#### Alternative D: An always-on hub (a VM, or Cloudflare Durable Objects)

*   **Pros**: Single online authority; avoids NAT traversal and gives seconds-level sync.
*   **Cons**: Costs money or depends on a hosted service.
*   **Reason for Rejection**: Violates the \$0 / no hosted sync server constraint.

#### Alternative E: Peer-to-peer first, bucket only when peers are offline

*   **Pros**: Fewer bucket requests during live sessions.
*   **Cons**: Edits made during P2P sessions do not reach the bucket until a mode switch, breaking G1 and adding online-detection edge cases.
*   **Reason for Rejection**: Breaks G1 (durable backup without a leader). R1 uses only the bucket; R3 adds the live layer carrying the same batch bytes without any mode switch.

#### Alternative F: Poll the bucket every few seconds

*   **Pros**: Lower latency without a live layer.
*   **Cons**: About 10,000 list requests per device per day at a 3 s interval, exceeding Backblaze B2's 2,500/day account-wide Class C free cap and Cloudflare R2's Class A free budget across multiple devices.
*   **Reason for Rejection**: Exceeds free-tier S3 request limits. R1 accepts ≤ 130 s end-to-end latency, and R3 adds seconds-level sync via the live layer and doorbell.

#### Alternative G: One shared snapshot overwritten by an elected leader (today's design)

*   **Pros**: Single object to fetch on catch-up.
*   **Cons**: Split-brain leaders overwrite each other; nothing is backed up while no leader is online; leader election mixes transport IDs with Loro IDs ([leader-election.service.ts](../../src/core/engine/leader-election.service.ts#L78-L99)).
*   **Reason for Rejection**: Causes data loss under split-brain and violates G1.

#### Alternative H: MLS group encryption (OpenMLS)

*   **Pros**: Standard group key management protocol with forward secrecy.
*   **Cons**: Adds large WASM/state-machine complexity designed for large dynamic groups rather than < 20 members; encryption is out of scope for R1.
*   **Reason for Rejection**: Out of R1 scope (encryption is Phase 2) and excessive protocol overhead for small personal/family groups.

#### Alternative I: A plain synced folder (iCloud Drive, Google Drive, Dropbox, Syncthing) or a free Git repo as the durable layer

*   **Pros**: \$0 with no S3 setup; many users already have one.
*   **Cons**: Sync delay, conflict handling, and file-count limits vary by provider; Obsidian mobile WebViews cannot reliably reach arbitrary synced folders.
*   **Reason for Rejection**: Unreliable mobile WebView access and inconsistent provider semantics. The `ObjectStore` interface (§11) keeps this pluggable later.

#### Alternative J: Encrypted Nostr events as a short-term mailbox

*   **Pros**: Free, needs no bucket.
*   **Cons**: Public relays give no retention guarantee; requires Phase 2 encryption.
*   **Reason for Rejection**: No durability guarantee for G1/G5. Nostr is reserved for R3 signaling and the doorbell.

### Alternatives for R1-specific decisions

#### Alternative K: Download the whole vault when a device is linked (instead of D2)

*   **Pros**: Every device holds the complete vault on disk, so search, backlinks, Dataview, and agents work everywhere; no placeholders or fetch path.
*   **Cons**: Slow initial link over mobile data for large vaults, consumes phone storage, and burns B2 download bandwidth on every fresh link.
*   **Reason for Rejection**: Violates G6's fast-linking and bounded mobile storage goals; users who want a full local copy can enable `Keep full copy` (D5).

#### Alternative L: Download notes right away and attachments lazily (instead of D2)

*   **Pros**: Search and links work immediately while large binaries stay on demand.
*   **Cons**: Still downloads thousands of individual per-note snapshot objects at link time (until snapshot packing lands) and loads every note into mobile storage.
*   **Reason for Rejection**: Unpacked per-note downloads fail the < 10 s link target (G6) on mobile without pulling snapshot packing into R1.

#### Alternative M: A minimal signed device log in R1 (instead of D3)

*   **Pros**: Leaked bucket credentials alone could not inject edits; Loro peer IDs would be bound to authorized devices in R1.
*   **Cons**: Pulls member-log verification, rollback handling, and quarantine UI from R2 (M4) into R1.
*   **Reason for Rejection**: R1 is an internal development milestone not published to users before R2, so pulling M4 security machinery forward delays M0–M3 without production benefit. Self-proving device IDs and deterministic `mainPeer` are retained by M4.

#### Alternative N: Trusted keys carried in the link QR (instead of D3)

*   **Pros**: Trust starts from a physical scan with no shared log file.
*   **Cons**: Needs a merge rule for key lists published by different devices; devices linked from different parents trust each other late.
*   **Reason for Rejection**: Throwaway mechanism that would be replaced immediately by the M4 member log in R2.

#### Alternative O: No file on disk until it is downloaded (instead of D4)

*   **Pros**: Everything on disk is real content; disk bridge and external tools need no placeholder checks.
*   **Cons**: Wiki links appear unresolved in Obsidian and clicking one creates an empty note, requiring fragile create-interception hooks that can produce duplicate notes when missed.
*   **Reason for Rejection**: Create-interception is fragile across Obsidian mobile/desktop lifecycles and risks creating accidental duplicates, whereas deterministic placeholder files preserve the link graph with a single mechanism.

#### Alternative P: Placeholders for notes only, nothing on disk for attachments (instead of D4)

*   **Pros**: Keeps the markdown link graph without zero-byte binary files.
*   **Cons**: Requires both placeholder handling for notes and create-interception for missing attachments.
*   **Reason for Rejection**: Doubles mechanism complexity for one problem.

#### Alternative Q: `Keep full copy` on by default on desktop (instead of D5)

*   **Pros**: Desktops become complete vaults by default, so agents and search work without extra setup.
*   **Cons**: Every newly linked desktop immediately downloads the entire vault, creating platform-divergent default behaviour.
*   **Reason for Rejection**: Keeps default behaviour uniform across platforms and avoids surprise bulk downloads on new desktops; users running local agents enable `Keep full copy` in settings.

#### Alternative R: Automatic eviction of files not opened for N days (instead of D6)

*   **Pros**: Phone storage stays bounded with no user action.
*   **Cons**: Requires last-opened tracking and a background eviction timer, and silently removes offline access to files the user expects to remain readable.
*   **Reason for Rejection**: Silent eviction breaks offline predictability on phones; manual `Free up space` keeps offline availability explicit and avoids eviction state.

#### Alternative S: Keep incoming update payloads for unfetched notes locally (instead of D7)

*   **Pros**: Opening a note requires only one snapshot download with no batch re-downloads.
*   **Cons**: Phone IndexedDB storage grows with every edit to unfetched notes until compaction catches up.
*   **Reason for Rejection**: Violates bounded mobile storage for unfetched notes. Persisting only the tiny `docBatches` inverted index (D7) avoids blind batch re-downloads without storing unfetched payloads.

#### Alternative T: One bucket folder per note for updates (instead of D7)

*   **Pros**: A device downloads only updates for notes it holds.
*   **Cons**: One upload per changed note per push and one `ListObjectsV2` per held note per poll, blowing past B2 free-tier request caps.
*   **Reason for Rejection**: Breaks S3 free-tier request budgets and diverges from the brief's bucket layout.

#### Alternative U: Store base text for the 3-way merge instead of a frontier

*   **Pros**: The base is readable without Loro.
*   **Cons**: Duplicates every fetched note's full text in IndexedDB even though Loro's `forkAt(base.frontier)` already reconstructs the exact base state.
*   **Reason for Rejection**: Doubles local IndexedDB storage for data the CRDT already holds.

#### Alternative V: Apply a disk edit as `text.update(diskText)` against the current head (today's behaviour)

*   **Pros**: No fork and no bridge peer ID.
*   **Cons**: Deletes remote changes imported after the file was last written ([vault-reconciler.service.ts](../../src/core/reconciler/vault-reconciler.service.ts#L694-L712)).
*   **Reason for Rejection**: Causes silent data loss and violates G4. R1 uses direct `update(diskText)` only when the note's current frontier equals `base.frontier`.

## Non-Functional Requirements

*   **Security & Privacy.**
    *   Bucket contents, including `mirror/`, are plaintext in R1. Anyone with bucket credentials can read the vault and, under D3, add edits through a new device ID. This is accepted strictly because R1 is an internal development milestone and will not be published to users until R2's signed member list ships.
    *   The link QR carries bucket credentials in plaintext. The modal warns: `"Anyone who sees this code can read and change your vault."`
    *   Device private keys live in `app.saveLocalStorage`, never in the vault folder or `data.json`.
    *   Diagnostics exports replace note text and file names with 8-hex-character sha256 prefixes.
*   **Performance & Latency.**
    *   Edit → bucket: ≤ 70 s while typing, ~10 s after the last edit (G1).
    *   End-to-end phone ↔ desktop sync: ≤ 130 s (about 2 minutes) at 60 s poll (G2, D12).
    *   Fresh device to visible file tree: 1 prefix list + 1 manifest per device + 1 vault snapshot + the vault tail. Target < 10 s for a 2,000-note vault on Wi-Fi.
    *   Opening an unfetched note: 1 snapshot download plus only the batches touching `docId` (via the local `docBatches` inverted index; or batches past `covered[deviceId] ?? 0` for unindexed/new devices).
    *   **Account-wide B2 request budget (8-hour active day, B2 free Class C cap = 2,500/day account-wide):**
        *   Each device runs prefix discovery ~32 times/day (every 15 min + launch/resume) and lists only the other `D - 1` devices on each poll tick (never its own prefix).
        *   2 devices @ 60 s poll: `2 × (32 + 480 × 1) = 1,024` Class C calls/day (< 2,500).
        *   3 devices @ 90 s poll: `3 × (32 + 320 × 2) = 2,016` Class C calls/day (< 2,500).
        *   Writes: ≤ 480 Class A `PUT`s per device per 8-hour day (B2 Class A is free).
    *   Ed25519 signing and verification are estimated at ~1 ms per batch on mobile WebViews (once per batch).
*   **Storage growth.** No deletion in R1, so the bucket grows by ~100 batches per device per day (a few KB each) plus snapshots for changed notes at each compaction: roughly 20–90 MB per device per 6 months, compared to B2's 10 GB free tier.
*   **Rollout & Rollback.** No existing users. R1 replaces the old engine on the development branch behind no feature flag and is not published to users until R2 completes. Rollback = install the previous plugin version with a new bucket prefix. R1 writes only under `<vaultId>/`, so old layouts are never touched. Format headers let R2 read R1 data.

## Risks & Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| **iOS IndexedDB eviction** | iOS may clear `LocalStore` while vault files and `app.saveLocalStorage` keys remain on disk, losing `bases`, `outbox`, and poll cursors. | On launch, if `LocalStore('meta')` is empty while files exist on disk, list own prefix for `nextSeq`, run catch-up, recognize note placeholders by `p2p-sync: placeholder` frontmatter, and treat non-placeholder files on disk with no base as local content to merge/preserve rather than overwrite. |
| **Mobile WebView WASM RAM limits** | Loading many Loro docs during `Keep full copy` or compaction can crash mobile Obsidian. | Keep `maxLruNoteDocs` bounded (default 20 on mobile, 50 on desktop) using an O(1) `Map`-based LRU in `note-store.ts`, and compact docs sequentially one at a time, evicting each doc after snapshot export. |
| **Active-editor race during on-demand fetch** | Opening an unfetched note loads the placeholder into the editor before the async fetch finishes. | Single-flight `fetch(docId)` + `vault.process` for open markdown files; write fetched content only if disk bytes still match the placeholder hash (never clobbering user edits). |
| **External moves of unfetched zero-byte attachments** | Moving a folder containing ≥ 2 zero-byte attachment placeholders outside Obsidian causes A5 hash matching to see duplicate empty-file hashes and treat them as delete + create. | Known R1 limit: move unfetched attachments inside Obsidian (which fires a vault rename event) or enable `Keep full copy` on devices where external tools reorganize attachments. |
| **Leaked bucket credentials under D3** | Without a member list in R1, anyone with bucket credentials can mint a new `deviceId` and upload signed batches. | R1 is an internal development milestone not released to users before R2's signed member list (M4). Link QR displays an explicit plaintext warning. |
| **Concurrent `mirror/` overwrite race** | Two devices compacting at the same time can overwrite `mirror/<diskPath>` or `mirror/_index.json` out of order. | Accepted eventual-consistency trade-off for the human-readable projection; the canonical CRDT state in `updates/` and `snapshots/` is create-only and unaffected, and the next compaction refreshes `mirror/`. |

--------------------------------------------------------------------------------

## Additional Resources

*   [serverless-sync-concepts-brief.md](serverless-sync-concepts-brief.md): frozen concepts brief; Key Decisions, A1–A5, build plan.
*   [serverless-sync-design.md](serverless-sync-design.md): frozen high-level design; request budget, bucket layout, catch-up, history.
*   [2026-12-12_DRIFT_REPORT.md](../../2026-12-12_DRIFT_REPORT.md) and the per-directory `README.md` contracts.
*   Loro API (`node_modules/loro-crdt/nodejs/loro_wasm.d.ts`, checked during drafting on 1.10.8; target is 1.21.1): `subscribeLocalUpdates`, `forkAt`, `setNextCommitMessage`, `export({ mode: 'updates-in-range' | 'snapshot' })`, `importBatch`.

## Future Improvements

*   **Snapshot packing.** Pack many small per-doc snapshots into a few large bundle objects to cut per-note requests for `Keep full copy` devices.
*   **Bucket-side batch tables of contents.** Write a small per-batch index (doc IDs only) next to each batch, so even a brand-new device that has not polled yet downloads only batches touching an opened note.
*   **Background pre-fetch** of recently changed notes for offline use.
*   **Plain-folder durable layer** behind `ObjectStore` (Alternative I).

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Work is ordered by milestone. Each milestone passes `npm run build`, `npm run lint`, `npm test`, `npm run test:smoke`, and its exit test. **Nothing in R1 deletes bucket objects.** Paths are relative to the repo root.

### M0 — Foundations

#### 1. `package.json` (Modify)

*   **Type / Scope**: Build configuration.
*   **Proposed Changes**:
    *   Upgrade `loro-crdt` from `^1.4.3` (1.10.8 installed today) to `^1.21.1` and regenerate `package-lock.json`. Before relying on `subscribeLocalUpdates`, `forkAt`, `setNextCommitMessage`, `export({ mode: 'snapshot' | 'updates-in-range' })`, and `importBatch`, verify their signatures against the upgraded `loro_wasm.d.ts`. The existing test suite must pass on the new version before any old code is deleted.
    *   Upgrade `@typescript-eslint/parser` and `@typescript-eslint/eslint-plugin` from `5.29.0` to `^8.x` (compatible with `typescript@^5.9.3` and `eslint@^8.57.1`).
    *   Add dependencies `@noble/curves` (imported via `@noble/curves/ed25519` subpath for tree-shaking) and `@noble/hashes` (sha256 in Node and WebView without async `crypto.subtle`). Add dev dependency `fast-check`.
    *   Add script `"lint:core": "eslint src/core --max-warnings 0"`, update `"lint"` to `eslint "src/**/*.ts"`, and add `"test:smoke": "node scripts/core-smoke.mjs"`.
    *   **Do not remove** `mqtt`, `trystero`, `@trystero-p2p/firebase`, `ws`, `@types/ws`, or `@codemirror/{state,view}` in M0; those are removed in M2 alongside the Removals table so M0–M1 builds and legacy tests stay green.

#### 2. `esbuild.config.mjs` (Modify — M0 verify, M2 cleanup)

*   **Type / Scope**: Bundler configuration.
*   **Proposed Changes**: In M0, verify and update `loroOptimizedBase64Plugin` (literal substring patches against `node_modules/loro-crdt/base64/index.js`) so `npm run build` cleanly bundles `loro-crdt@^1.21.1`. In M2, remove `aliasPlugin` and its dead `ws`, `trystero`, and `src/mqtt-patched.ts` aliases.

#### 3. `.eslintrc.cjs` (Create)

*   **Type / Scope**: Lint configuration (the repo has none today).
*   **Proposed Changes**: `@typescript-eslint` parser and recommended rules. Ignore `archive/**`. In M0–M1, ignore legacy `src/core/{engine,interfaces,reconciler}/**` and apply `no-restricted-imports` (banning `obsidian`, `svelte`, `svelte/*`, `**/adapters/**`, `**/ui/**`, `**/utils/logger`, `**/settings`, `**/settings-types`, `**/main`) to the new R1 core paths (`src/core/{ports.ts,index.ts,sync-core.ts,model/**,bridge/**,sync/**,history/**,testing/**}`). In M2 (after legacy core directories are removed), widen the override to `src/core/**`.

#### 4. `.github/workflows/ci.yml` (Modify)

*   **Type / Scope**: CI.
*   **Proposed Changes**: Run on pushes and PRs to `main` and `develop-rearch`. Steps after install: `npm run lint`, `npm run build`, `npm test`, `npm run test:smoke`.

#### 5. `jest.config.js` (Modify)

*   **Type / Scope**: Test configuration.
*   **Proposed Changes**: Raise `testTimeout` to `20000` (simulation runs). Add `testPathIgnorePatterns: ['/archive/']`. Update `transformIgnorePatterns` to transform ESM packages `@noble/*` alongside `@trystero-p2p|trystero` (drop trystero in M2). Keep `moduleNameMapper` for `obsidian` in Jest; core isolation without `obsidian` is enforced by `.eslintrc.cjs` and `npm run test:smoke`.

#### 6. `src/core/ports.ts` (Create)

*   **Type / Scope**: Core interfaces (the only way `src/core` touches platform APIs).
*   **Proposed Changes**: Define complete, valid TypeScript port interfaces:

    ```ts
    export type StoreName = 'notes' | 'bases' | 'outbox' | 'meta' | 'logs';

    export class ObjectStoreError extends Error {
      constructor(
        public readonly op: 'put' | 'get' | 'list' | 'head' | 'meta',
        public readonly status: number | undefined,
        message: string,
      ) { super(message); }
    }

    export interface BucketMetadata {
      versioning: 'enabled' | 'suspended' | 'disabled' | 'unknown';
      lifecycle: 'configured' | 'none' | 'unknown';
    }

    export interface ObjectStore {
      put(key: string, body: Uint8Array, opts?: { ifNoneMatch?: boolean }): Promise<'created' | 'exists'>;
      get(key: string): Promise<Uint8Array | null>;
      list(prefix: string, opts?: { startAfter?: string; delimiter?: string; max?: number }):
        Promise<{ keys: string[]; prefixes: string[]; truncated: boolean }>;
      head(key: string): Promise<boolean>;
      getBucketMetadata(): Promise<BucketMetadata>;
    }

    export interface LocalStore {
      get<T>(store: StoreName, key: string): Promise<T | undefined>;
      put<T>(store: StoreName, key: string, value: T): Promise<void>;
      delete(store: StoreName, key: string): Promise<void>;
      deleteMany(store: StoreName, keys: string[]): Promise<void>;
      keys(store: StoreName): Promise<string[]>;
      entries<T>(store: StoreName): Promise<Array<[string, T]>>;
    }

    export interface DiskPort {
      read(path: string): Promise<Uint8Array | null>;
      write(path: string, bytes: Uint8Array): Promise<void>;
      remove(path: string): Promise<void>;
      rename(from: string, to: string): Promise<void>;
      mkdir(path: string): Promise<void>;
      stat(path: string): Promise<{ mtime: number; size: number } | null>;
      list(): Promise<Array<{ path: string; mtime: number; size: number }>>;
    }

    export interface SecureStore {
      get(key: string): string | null;
      set(key: string, value: string): void;
    }

    export interface PlatformEnv {
      isOnline(): boolean;
      isWifiOrDesktop(): boolean;
    }

    export interface EditorPort {
      ignoreNext(path: string): void;
      isEditorOpen(path: string): boolean;
    }

    export interface Clock {
      now(): number;
      setTimeout(fn: () => void, ms: number): unknown;
      clearTimeout(handle: unknown): void;
    }

    export interface Random {
      bytes(n: number): Uint8Array;
    }

    export interface Logger {
      debug(msg: string, data?: Record<string, unknown>): void;
      info(msg: string, data?: Record<string, unknown>): void;
      warn(msg: string, data?: Record<string, unknown>): void;
      error(msg: string, data?: Record<string, unknown>): void;
    }
    ```

    No `delete` method exists on `ObjectStore` in R1.

#### 7. `src/core/testing/in-memory-object-store.ts` (Create)

*   **Type / Scope**: Test double inside core.
*   **Proposed Changes**: Map-backed `ObjectStore` with lexicographic `list`, `startAfter`, `delimiter`, `ifNoneMatch`, and `getBucketMetadata()`. Fault hooks: `failNext(op, n)`, `delayVisibility(ms)`, `setDuplicateListResults(enabled: boolean)`, `setReorderListResults(seed: number | null)`.

#### 8. `src/core/testing/in-memory-local-store.ts` and `src/core/testing/memory-disk.ts` (Create)

*   **Type / Scope**: Test doubles.
*   **Proposed Changes**: Map-backed `LocalStore` (5 stores) and `DiskPort`; `memory-disk` supports `simulateExternalEdit(path, bytes)` and `simulateExternalRename(from, to)` that bypass the watcher.

#### 9. `src/core/sync/envelope.ts` (Create)

*   **Type / Scope**: Core module (envelope + bucket keys).
*   **Proposed Changes**:
    *   Wire format: `magic "OP2P" (4 B) | u8 envelopeVersion = 1 | u32 BE headerLen | header (msgpack) | payload | u32 BE sigLen | Ed25519 signature (64 B)`. Signature covers `magic..payload`.
    *   `EnvelopeHeader`: `{ kind: 'batch' | 'snapshot' | 'manifest'; formatVersion: 1; minReaderVersion: 1; pluginVersion: string; loroVersion: string; encrypted: false; vaultId: string; deviceId: string; publicKey: Uint8Array; seq?: number; createdAt: number /* epoch ms */; parts?: Array<{ docId: string; offset: number; length: number }> }`.
    *   `encodeEnvelope`, `decodeEnvelope`, `verifyEnvelope` (checks `deviceId === base32(sha256(publicKey)).slice(0, 16)` using RFC 4648 lowercase unpadded Base32 `a-z2-7` and verifies the Ed25519 signature). `FORMAT_VERSION = 1`, `MIN_READER_VERSION = 1`, `VAULT_DOC_ID = 'vault'`. msgpack via `@msgpack/msgpack`.
    *   Key builders and parsers in the same module (or `src/core/sync/keys.ts`): `updateKey(vaultId, deviceId, seq)`, `snapshotKey`, `manifestKey`, `blobKey`, `mirrorKey`, `vaultJsonKey`, `pad12(n)`, `parseSeq(key)`.

#### 10. `src/core/sync/diagnostics.ts` (Create)

*   **Type / Scope**: Core module (`LogBuffer` + `BackupStatus`).
*   **Proposed Changes**:
    *   `LogBuffer`: ring buffer of 5,000 entries `{ t, level, msg, data }`; `startFlush(localStore)` flushes every 30 s to `LocalStore('logs')`; `export(redact)` returns JSON with any `path`, `name`, or `text` field (traversed recursively) replaced by an 8-hex-character sha256 prefix.
    *   `BackupStatus`: observable `{ lastConfirmedUploadAt, pending, oldestPendingAt, lastPollAt, lastError, readOnlyReason? }` consumed by the status bar and Sync tab.

#### 11. `src/utils/logger.ts` (Modify)

*   **Type / Scope**: Utility.
*   **Proposed Changes**: Implement the core `Logger` port. Expose `attachLogBuffer(buf: LogBuffer)` (wired in `bootstrapper.ts` once `LocalStore` is ready) so every log call appends to the buffer. Keep console output gated by `enableDebugLogs`.

#### 12. `tests/sim/harness.ts`, `tests/sim/scheduler.ts`, `tests/sim/sim-device.ts` (Create)

*   **Type / Scope**: Simulation harness.
*   **Proposed Changes**: `SimDevice` wraps one `SyncCore` (from M2 onwards; in M0 a stub that writes/reads signed batches) with its own in-memory stores and memory disk. `Scheduler(seed)` interleaves device actions and fault injection. `harness.converge()` runs polls until no device changes for 3 rounds, then asserts identical view hashes and fetched-note hashes.

#### 13. `tests/sim/harness.test.ts` (Create)

*   **Type / Scope**: Test.
*   **Proposed Changes**: M0 exit test: 3 devices, random envelope writes with faults, every device ends with the same set of verified batches.

#### 14. `src/core/index.ts`, `tests/smoke/core-smoke.ts`, and `scripts/core-smoke.mjs` (Create)

*   **Type / Scope**: Core entry point and Node smoke test (no Jest, no `obsidian` mock).
*   **Proposed Changes**: In M0, `src/core/index.ts` exports the M0 modules (`ports`, `sync/envelope`, `sync/diagnostics`, `testing/*`), and `core-smoke.ts` encodes/verifies a signed envelope through `InMemoryObjectStore` in plain Node. `scripts/core-smoke.mjs` bundles `core-smoke.ts` with the esbuild API (`platform: 'node'`, only `loro-crdt` external, no `obsidian` alias) and runs it with `node` (failing immediately if any core module imports `obsidian`). In M2, expand `core-smoke.ts` to instantiate two `SyncCore`s on one `InMemoryObjectStore`, edit a note on one, poll on the other, and assert equal text.

#### 15. `tests/core/envelope.test.ts` (Create)

*   **Type / Scope**: Unit test.
*   **Proposed Changes**: Round trip; tampered payload fails; `deviceId` not matching `publicKey` fails; `minReaderVersion` above own version returns `unsupported`.

### M1 — Correct merges (no network)

#### 16. `src/core/model/doc-id.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `docIdFor(vaultId, path, registry) → string` implementing `base32(sha256(utf8(vaultId) ‖ 0x00 ‖ utf8(lowercase(NFC(path))) ‖ 0x00 ‖ utf8(String(n))))[0..26]` (RFC 4648 lowercase unpadded Base32), incrementing `n` while the candidate `docId` exists anywhere in `registry` (live or deleted).

#### 17. `src/core/model/genesis.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `genesisUpdate(docId, text) → { peer: bigint, bytes }` builds the first insert in a fresh `LoroDoc` with big-endian `peer = u64(sha256(utf8("genesis") ‖ 0x00 ‖ utf8(docId) ‖ 0x00 ‖ utf8(text)))` and `setRecordTimestamp(false)`.

#### 18. `src/core/model/vault-model.ts` (Create)

*   **Type / Scope**: Core module, replaces `loro-core.ts` (in M2).
*   **Proposed Changes**: Owns the vault `LoroDoc` (`tree`, `registry` per Technical Plan §2). API: `createFile(path, kind, docId, createdPeer)`, `createFolder(path, createdPeer)`, `move(nodeId, newParentPath, newName)`, `softDelete(docId, deviceId)`, `softDeleteFolder(nodeId)` (sets `deleted: true` on folder node data), `incrementLastEdit(docId, deviceId)`, `setBlob(docId, hash, size)`, `export/import`, `subscribeLocalUpdates`. Never calls `tree.delete` or removes registry entries.

#### 19. `src/core/model/note-store.ts` (Create)

*   **Type / Scope**: Core module, replaces `doc-repository.service.ts` (in M2).
*   **Proposed Changes**: Loads/saves note `LoroDoc`s from `LocalStore('notes')`, using an internal ~15-line dependency-free `Map`-based O(1) LRU (`maxLruNoteDocs`, default 20 mobile / 50 desktop) and debounced save (2 s). Subscribes to each loaded doc's local updates and forwards `{ docId, bytes }` to the outbox (does **not** mutate `vaultDoc.lastEdit` per commit; `uploader.ts` coalesces `lastEdit` once per batch). `drop(docId)` for `Free up space`. Sets each doc's peer ID to `mainPeer`.

#### 20. `src/core/model/tree-view.ts` (Create)

*   **Type / Scope**: Core module, replaces `tree-index.service.ts` and all conflict code (in M2).
*   **Proposed Changes**: `computeView(vault, fetched: Set<docId>, prev?) → { entries, notices }` per Technical Plan §3 (global same-`docId` collapse, `(createdLamport, createdPeer)` tie-breaking, A3 visibility against `deleted` map, transition-only A2/A3 notices). Pure: a unit test asserts the vault doc's version vector is unchanged after the call.

#### 21. `src/core/bridge/disk-bridge.ts` (Create)

*   **Type / Scope**: Core module (includes placeholder helpers and exact-hash rename detector), replaces `vault-reconciler.service.ts` (in M2).
*   **Proposed Changes**:
    *   Placeholder helpers: `notePlaceholder(docId) → Uint8Array`, `attachmentPlaceholder() → Uint8Array(0)`, `placeholderHash(docId, kind)`, `isPlaceholderFrontmatter(bytes) → boolean`.
    *   Rename detector: `detectRenames(disappeared: Base[], appeared: { path, hash }[]) → { renames, deletes, creates }` — rename only for a unique exact hash match (A5).
    *   Bridge API: `applyView(diff)` (CRDT → disk, registering writes via `EditorPort.ignoreNext`), `onDiskChange(path)`, `onDiskBatch(events)`, `startupScan()`.
    *   3-way merge: if `base.placeholder` is true, do not merge or upload, refuse to overwrite user bytes on fetch, and emit a notice; if a new `.md` file has `isPlaceholderFrontmatter`, ignore it. For fetched files where `doc.frontier !== base.frontier`, `forkAt(base.frontier)` reusing `mainPeer` when `fork.version().get(mainPeer) === doc.version().get(mainPeer)`, else a fresh random bridge peer. Commit message `"external edit"` when `EditorPort.isEditorOpen(path)` is false.
    *   For new/updated binaries, pass `{ blobHash, blobBytes }` to the outbox alongside the `setBlob` vault update.

#### 22. `src/core/bridge/vault-filter.ts` (Copy from `src/core/reconciler/vault-filter.ts` in M1; delete legacy copy in M2)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: Copy to `src/core/bridge/vault-filter.ts` in M1 (leaving the legacy file intact until M2 so M1 builds stay green) and add exclusion for `p2p-diagnostics-*.json`.

#### 23. Tests for M1 (Create)

*   **Type / Scope**: Unit and property tests.
*   **Proposed Changes**:
    *   `tests/core/doc-id.test.ts`: same path (including case/NFC variants) and registry → same ID; deleted or renamed-away path gets `n = 1` for a new note.
    *   `tests/core/genesis.test.ts`: identical content dedupes; different content gives the same order regardless of import order.
    *   `tests/core/tree-view.test.ts`: A3 restore (including concurrent double-delete and binary replace), A4 suffixes (case/NFC variants), global A2 collapse across moves, transition-only notices, purity.
    *   `tests/core/disk-bridge.test.ts`: external edit after remote import keeps both (the bug at [vault-reconciler.service.ts](../../src/core/reconciler/vault-reconciler.service.ts#L694-L712)); A5 rename detection cases (unique hash match → rename; duplicate hash match → delete + create; modified-and-moved → delete + create; delete only; create only); placeholder never uploaded; modified placeholder ignored without data loss; copied placeholder frontmatter ignored.
    *   `tests/sim/merge-properties.test.ts`: `fast-check` over random creates, edits, renames, deletes, and external edits across 3 devices exchanging raw updates directly (no bucket yet) → identical views, no `(Conflict` paths, no lost inserted text. Includes CUJ 3.

### M2 — Bucket sync for one person's devices + legacy cutover

#### 24. `src/core/sync/device-identity.ts` (Create)

*   **Type / Scope**: Core module, replaces `loro-identity-manager.ts`.
*   **Proposed Changes**: `loadOrCreate(secureStore, vaultId)` returns `{ deviceId, publicKey, sign(bytes), mainPeer }`. `mainPeer = u64(sha256("main" ‖ 0x00 ‖ publicKey))` (big-endian). Uses `@noble/curves/ed25519`. No `rotate()` in R1.

#### 25. `src/adapters/obsidian/local-secure-store.ts` (Create)

*   **Type / Scope**: Adapter.
*   **Proposed Changes**: Implements `SecureStore` via `app.loadLocalStorage` / `app.saveLocalStorage`, key `p2p-device-key-<vaultId>`.

#### 26. `src/core/sync/outbox.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `append({ docId, bytes, blobHash?, blobBytes? })` (awaits `LocalStore('outbox')` write), `peekAll()`, `remove(ids)`, `hasPending(docId)`, `count()`, `oldestAt()`.

#### 27. `src/core/sync/uploader.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: Cadence timers (10 s idle, 60 s max, on background). Right before packing a batch, calls `vaultModel.incrementLastEdit(docId, deviceId)` once per modified doc in the batch (coalescing the vault-doc update into the same batch). Uploads any staged blobs first (`blobs/<hash>`, create-only, skip if `head` true). Builds one batch envelope with `parts` as a flat array sorted by `docId` (one part per outbox entry, imported on read via `importBatch`). Computes `nextSeq` from `LocalStore('meta')` (initialized by listing own prefix once at startup). Sends `put(..., { ifNoneMatch: true })`; on `501`/`400` rejecting `If-None-Match`, caches `conditionalPut: false` in `LocalStore('meta')` and falls back to `head` + `put`; on `'exists'` (`412`), relists own prefix and retries. Updates local `lastSeq` in `LocalStore('meta')`, removes outbox entries, and updates `BackupStatus`.

#### 28. `src/core/sync/verifier.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `verifyBatch(env) → 'ok' | 'unsupported' | { invalid: string }`: checks `minReaderVersion` (`> FORMAT_VERSION` → `'unsupported'`, entering read-only mode), `deviceId === base32(sha256(publicKey))[0..16]`, and Ed25519 signature over `magic..payload`. Invalid batches are logged and surfaced as rate-limited error notices. (`peerClaims`, op-level peer inspection, and persistent Quarantine are deferred to R2.)

#### 29. `src/core/sync/poller.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: 60 s timer in foreground (configurable), plus `pollNow()` on launch/resume. Runs device-prefix discovery (`delimiter: '/'`) on launch, resume, `pollNow()`, and every 15 minutes; skips its own `deviceId` prefix during regular polling. Lists each other device prefix with `startAfter` cursor (`LocalStore('meta')`), downloads, verifies, appends `(deviceId, seq)` per touched `docId` into the local inverted index (`LocalStore('meta', 'docBatches')`), imports vault-doc parts and parts for fetched notes (D7), drops unfetched payloads (no 200-batch RAM cache), and emits `remoteChanged`.

#### 30. `src/core/sync-core.ts` and `src/core/index.ts` (Create / Update)

*   **Type / Scope**: Core composition root.
*   **Proposed Changes**: `createSyncCore({ ports, vaultId, settings }) → SyncCore` wiring model, view, bridge, outbox, uploader, poller, history, diagnostics, and (in M3) fetcher/compactor/mirror. Public API: `start()`, `stop()`, `createVault()`, `onAppBackground()`, `onAppForeground()`, `fetch(path)`, `freeUpSpace(paths)`, `setKeepFullCopy(bool)`, `compactNow()`, `checkBucket()`, `exportDiagnostics()`, `history(path)`, `revert(path, frontier)`, `status$`, `notices$`, `remoteChanged$`, `queue$`. In M2, `fetch`, `freeUpSpace`, `setKeepFullCopy`, and `queue$` are explicit M2 stubs (no-op / empty observable) replaced by M3 modules so M2 compiles green. `createVault()` generates `vaultId`, writes `vault.json` create-only, scans disk, and triggers initial upload. `index.ts` re-exports only `createSyncCore`, `SyncCore`, `HistoryItem`, and port types. Expand `tests/smoke/core-smoke.ts` in M2 to test two `SyncCore`s exchanging an edit via `InMemoryObjectStore`.

#### 31. `src/adapters/storage/s3-object-store.ts` (Create)

*   **Type / Scope**: Adapter, replaces `s3-sync.service.ts`.
*   **Proposed Changes**: `ObjectStore` over `@aws-sdk/client-s3` (`forcePathStyle: true`, `PutObject` with `IfNoneMatch: '*'`, `GetObject`, `ListObjectsV2` with `StartAfter`/`Delimiter`, `HeadObject`, `GetBucketVersioning`, `GetBucketLifecycleConfiguration` returning `'unknown'` on failure) using `ObsidianHttpHandler` (`requestUrl`). Maps HTTP errors to `ObjectStoreError`. No `.probe` writes.

#### 32. `src/adapters/storage/indexed-db.provider.ts` (Modify)

*   **Type / Scope**: Adapter.
*   **Proposed Changes**: Implement `LocalStore` (including `entries` and `deleteMany`). New DB name `p2p-sync-<vaultId>`, version 1, 5 stores: `'notes' | 'bases' | 'outbox' | 'meta' | 'logs'`. Old DB is ignored (clean break).

#### 33. `src/adapters/obsidian/obsidian-filesystem.ts` and `obsidian-vault-watcher.ts` (Modify — moved from M1 to M2)

*   **Type / Scope**: Adapters.
*   **Proposed Changes**:
    *   `obsidian-filesystem.ts`: implement `DiskPort` (`read`, `write`, `remove`, `rename`, `mkdir`, `stat`, `list`) using `app.vault.adapter`, keeping `vault.process` for markdown writes of open files so the editor is not reset.
    *   `obsidian-vault-watcher.ts`: emit events to `DiskBridge.onDiskBatch` (debounced 300 ms), implement `EditorPort` (`ignoreNext`, `isEditorOpen` via `workspace.getLeavesOfType('markdown')`).

#### 34. `src/adapters/obsidian/status-bar.ts`, `commands.ts`, `open-hooks.ts`, `file-explorer-badges.ts` (Create)

*   **Type / Scope**: Adapter UI & lifecycle hooks.
*   **Proposed Changes**:
    *   `status-bar.ts`: renders `status$` (`"Backed up 40 s ago"`, `"3 changes not backed up"`, `"Read-only: update the plugin"`, `"Downloading 12 files"`). Click opens the Sync tab.
    *   `commands.ts`: commands `"Check bucket"`, `"Export diagnostics"`, `"Sync now"`, `"Compact now"`, `"Show link QR"`, `"Free up space for current file/folder"` (also in file-menu context), `"Fetch current file"`.
    *   `open-hooks.ts`: `workspace.on('file-open')` calls `core.fetch(path)` on placeholders and fetches unfetched embedded attachments from `metadataCache.getFileCache(file).embeds`, notifying `file-explorer-badges` on fetch start/end (with per-embed error isolation and guaranteed `finally` cleanup). `document.visibilitychange` → `core.onAppBackground()` / `core.onAppForeground()`.
    *   `file-explorer-badges.ts`: decorates `.nav-file-title[data-path]` in Obsidian's File Explorer with placeholder (`p2p-file-placeholder`) and active-fetch spinner (`p2p-file-fetching`) badges and accessible tooltips.

#### 35. `src/core/history/` & `src/ui/` History + Sidebar Cutover (Move/Modify/Delete — moved from M3 to M2 so M2 compiles green)

*   **Type / Scope**: Core history modules and UI views.
*   **Proposed Changes**:
    *   Move `src/core/engine/history.service.ts` → `src/core/history/history.service.ts`: depend on `NoteStore`, `VaultModel`, and injected `Logger` port (remove `../../utils/logger`, `LoroCore`, `PresenceService`). Peer names resolve from synced `VaultModel` device profiles (`devices` map, with deterministic Nature fallback via `src/core/history/device-names.ts`); surface `"external edit"` commit messages; `revert(docId, frontier)` applies `text.update(textAt(frontier))` as a new commit.
    *   Move `history-collator.ts` and `src/utils/history-utils.ts` → `src/core/history/`; extract `HistoryItem` into `src/core/history/history-types.ts` (removing the `ui/loroStore` Svelte dependency from core). Update `tests/history-collator.test.ts` → `tests/core/history-collator.test.ts`.
    *   `src/ui/loroStore.ts` (Modify): remove network/peer state and `p2p-types` imports; update `CollatedSession` import path to `../core/history/history-collator`; re-export `HistoryItem` from core; add `syncStatus` and `downloadQueue` stores fed from core observables.
    *   Sidebar & History UI:
        *   Modify `SidebarView.ts`, `SidebarTabs.svelte`, `SidebarContent.svelte`, `SyncView.svelte` (includes `"Compact now"` button with loading/disabled state), `HistoryView.svelte`, `HistoryViewAvatar.svelte` (update `history-utils` import), `HistoryViewTwoLine.svelte` (update `history-utils` import), `DiffView.svelte`, `HistoryDiffView.ts` (restore via `core.revert`).
        *   Create `src/ui/components/sync/BackupStatus.svelte` and `DownloadQueue.svelte`.
        *   Delete `SyncHealth.svelte`, `HistoryViewOld.svelte`, `RoomsTab.svelte`, `RoomsView.svelte`, `src/ui/components/sidebar/SyncTab.svelte`, and `HistoryTab.svelte` (the latter two are unused Lorem Ipsum placeholders).

#### 36. `src/settings-types.ts`, `src/settings.ts`, `src/ui/link-modals.ts` (Modify / Rename)

*   **Type / Scope**: Settings & link QR UI.
*   **Proposed Changes**:
    *   `src/settings-types.ts`: new `P2PSettings`: `settingsVersion: 1`, `vaultId`, `deviceName`, `enableDebugLogs`, `debugLevel`, `maxSyncFileSize`, `maxLruNoteDocs`, `keepFullCopy: false`, `pollIntervalSeconds: 60`, `s3Endpoint`, `s3Region`, `s3BucketName`, `s3AccessKeyId`, `s3SecretAccessKey`. Remove `userColor`, `enableQRCodeSetup`, `secretKey`, `enableS3Sync`, `snapshotIntervalMinutes`, `enableHumanReadableSnapshots`, `enableAggressiveReplication`, `syncDeltaFrequency`, `trashRetentionDays`, `ENABLE_QR_FUNCTIONALITY`, `LocalNetworkMode`, and all MQTT/WebRTC/LAN/mailbox fields.
    *   `src/settings.ts` (962 lines today): rewrite to three sections — **Bucket** (fields, `"Check bucket"`, `"Create vault in this bucket"`), **This device** (cosmetic Nature-series device name with random re-roll button and live profile sync, `Keep full copy` toggle, poll interval, read-only device ID), **Diagnostics** (debug logs, export).
    *   Rename `src/ui/qr-modals.ts` → `src/ui/link-modals.ts`: `ShowLinkQrModal` encodes `{ v: 1, vaultId, s3Endpoint, s3Region, s3BucketName, s3AccessKeyId, s3SecretAccessKey }` (msgpack + base64url) with the plaintext warning from NFRs. `ScanLinkQrModal` rejects `v !== 1` or missing fields with an error notice, prompts for confirmation before overwriting an existing non-empty `settings.vaultId`, writes settings, and runs catch-up.

#### 37. `src/bootstrapper.ts` and `src/main.ts` (Modify)

*   **Type / Scope**: Composition & plugin entry.
*   **Proposed Changes**:
    *   `src/bootstrapper.ts`: build ports (`LocalStore`, `S3ObjectStore`, `DiskPort`, `SecureStore`, `PlatformEnv` using `navigator.onLine`/`navigator.connection`/`Platform.isDesktop`, `EditorPort`, `Clock`, `Random`, `Logger` with `attachLogBuffer`) → `createSyncCore` → wire watcher, file explorer badges, open hooks, status bar, commands, sidebar → `core.start()`.
    *   `src/main.ts`: remove `generateVaultId()`, cursor extension registration, QR feature flag, `p2p-full-reset`/`confirmReset()`, the 4 legacy debug commands (`p2p-dump-debug-state`, `p2p-dump-loro-tree`, `p2p-print-peers`, `p2p-print-connections`), the 12 service proxy getters, the 5 legacy transport/config methods (`reloadLocalStrategy`, `reloadMqttStrategy`, `requestConfigFromPeer`, `shareConfigWithPeer`, `getRoomName`), and the 3 s history polling loop. Refresh history on `notices$`/`remoteChanged$`. `onunload` → `core.onAppBackground()` then `core.stop()`.

#### 38. M2 Build/Lint/Dependency Cleanup

*   **Type / Scope**: `package.json`, `esbuild.config.mjs`, `.eslintrc.cjs`, `jest.config.js`.
*   **Proposed Changes**: Remove `mqtt`, `trystero`, `@trystero-p2p/firebase`, `ws`, `@types/ws`, and `@codemirror/{state,view}` from `package.json`; remove `aliasPlugin` from `esbuild.config.mjs`; widen `.eslintrc.cjs` `no-restricted-imports` override to `src/core/**`; remove `@trystero-p2p|trystero` from `jest.config.js` `transformIgnorePatterns`.

#### 39. Tests for M2 (Create)

*   **Type / Scope**: Unit, adapter, and simulation tests.
*   **Proposed Changes**:
    *   `tests/core/uploader.test.ts`: cadence; coalesced `lastEdit` once per batch; seq from startup listing after cleared local state; lazy `If-None-Match` fallback on `501`/`400`; `'exists'` → relist and retry; outbox entries removed only after success.
    *   `tests/core/verifier.test.ts`: tampered batch → `invalid`, `deviceId` mismatch → `invalid`, unknown `minReaderVersion` → `unsupported`.
    *   `tests/core/poller.test.ts`: `startAfter` cursors; skips own prefix; 15-min prefix discovery cadence; records `docBatches` inverted index; drops unfetched payloads.
    *   `tests/adapters/s3-object-store.test.ts`: request shapes (`forcePathStyle`, `IfNoneMatch`, `StartAfter`) against a mocked `ObsidianHttpHandler`.
    *   `tests/sim/bucket-sync.test.ts`: 3 devices on the in-memory store with faults and crashes between outbox and upload → convergence, nothing lost (CUJ 5).

### M3 — Snapshots, catch-up, content on demand, mirror

#### 40. `src/core/sync/compactor.ts` (Create — includes manifest and mirror writer)

*   **Type / Scope**: Core module.
*   **Proposed Changes**:
    *   Manifest helpers: `buildCumulativeManifest(prevMerged, updatedDocs, polledBatchHeaders)` (carries forward all known entries and advances `covered[deviceId]` on unchanged docs when no polled batch touched them), `mergeManifests(list) → Map<docId, Entry[]>` (dominating entry, or all concurrent entries with per-device-`min` `covered`, missing = `0`).
    *   Catch-up helper: fresh-device / cleared-IDB path (list manifest prefixes → merged manifest → vault snapshot(s) → vault tail → write placeholders via bridge).
    *   Compactor: triggers per §8 (`PlatformEnv.isWifiOrDesktop()`) and supports manual `compact({ force: true })` (awaiting any in-flight background pass before running a fresh forced pass). Requires empty outbox for compacted docs. Compacts docs sequentially one at a time (evicting each doc after snapshot export to bound mobile WASM RAM), puts `snapshots/docs/<docId>/<sha256>` create-only, then writes cumulative manifest `<n>` last with `ifNoneMatch` retry. Never deletes. Skips when read-only.
    *   Mirror writer: after a successful manifest write, plain `put mirror/<diskPath>` for compacted notes whose text changed, then `put mirror/_index.json`. Skips placeholders.

#### 41. `src/core/sync/content-fetcher.ts` (Create)

*   **Type / Scope**: Core module (replaces M2 stubs in `SyncCore`).
*   **Proposed Changes**: `fetch(docId)` (single-flight per doc: downloads snapshot(s) + tail batches using `LocalStore('meta', 'docBatches')` inverted index when indexed, falling back to `covered[deviceId] ?? 0` for unindexed/new devices; prunes covered `docBatches` entries as manifests advance), `fetchBlob(hash)`, full-copy queue (concurrency 2, foreground only, progress on `queue$`), `freeUpSpace(docIds)` (checks `!outbox.hasPending(docId)`, drops local doc from `LocalStore('notes')`, writes placeholder).

#### 42. Tests for M3 (Create)

*   **Type / Scope**: Unit and simulation tests.
*   **Proposed Changes**:
    *   `tests/core/manifest.test.ts`: cumulative carry-forward; `covered` advancement on unchanged docs; concurrent entries merged with per-device `min` `covered`.
    *   `tests/core/content-fetcher.test.ts`: fetch = snapshot + indexed tail (and `covered ?? 0` fallback for new device); `Free up space` refuses when outbox non-empty; placeholder written after.
    *   `tests/core/compactor.test.ts`: manifest written last; crash between snapshot and manifest leaves readers on the old manifest; outbox-empty precondition; `<n>` retry on `exists`.
    *   `tests/core/mirror-writer.test.ts`: mirror matches view paths; placeholders never mirrored; `_index.json` lists live paths.
    *   `tests/sim/catch-up.test.ts`: fresh 4th device sees the full tree with placeholders; opening any note gives the same text as the other devices (CUJ 2, CUJ 6).

### Removals (land with M2, when the new path replaces the old)

| File | Action | Rationale |
|---|---|---|
| `src/core/engine/conflict-resolver.ts` | Delete | Writes conflict renames/deletes into the CRDT; replaced by the pure view (A1). |
| `src/core/engine/leader-election.service.ts` | Delete | No leader in R1. |
| `src/core/engine/sync-orchestrator.ts` | Delete | Old peer protocol (`n-push`, `n-reset` discarding history). R3 designs a transport-independent session. |
| `src/core/engine/loro.service.ts`, `loro-core.ts`, `doc-repository.service.ts`, `tree-index.service.ts`, `system-state-tracker.ts`, `note-reconciliation-types.ts`, `loro-identity-manager.ts`, `config-sharing.service.ts` | Delete | Replaced by `model/`, `sync/`, `sync-core.ts`, `device-identity.ts`; config sharing used `secretKey` over Trystero. |
| `src/core/reconciler/vault-reconciler.service.ts`, `reconciliation-state.ts`, `vault-filter.ts` (legacy copy) | Delete | Replaced by `src/core/bridge/disk-bridge.ts`, `vault-filter.ts`, and `bases` store. |
| `src/core/interfaces/index.ts`, `storage.ts`, `mailbox-backend.interface.ts` | Delete | Replaced by `src/core/ports.ts`; `index.ts` imported `obsidian`. |
| `src/adapters/storage/s3-sync.service.ts`, `s3-fallback.service.ts` | Delete | Leader snapshot overwrite; replaced by `s3-object-store.ts` + durable layer. |
| `src/adapters/network/mailbox-sync-orchestrator.ts`, `firebase-sync.service.ts`, `upstash-redis-sync.service.ts`, `redis-transport.ts` | Delete | Mailbox backends removed. |
| `src/adapters/obsidian/loro-syncable-document.ts` | Delete | Replaced by `note-store.ts` + `vault-model.ts`. |
| `src/security.ts` | Delete | `secretKey` and static-salt PBKDF2 removed. |
| `src/utils/greedy-batcher.ts`, `src/utils/node-metadata.ts`, `src/utils/obsidian-fetch.ts`, `src/utils/lru-cache.ts` | Delete | Unused or replaced (`lru-cache.ts` imported global `logger` and is replaced by a dependency-free `Map` LRU in `note-store.ts`). |
| `src/dev-config.ts` | Delete | Tunables for the old reconciliation protocol only. |
| `src/ui/components/sidebar/SyncTab.svelte`, `HistoryTab.svelte`, `RoomsTab.svelte`, `src/ui/components/views/RoomsView.svelte`, `src/ui/components/SyncHealth.svelte`, `HistoryViewOld.svelte` | Delete | Unused Lorem Ipsum placeholders (`SyncTab`/`HistoryTab`) or legacy P2P/Rooms UI. |
| `src/adapters/network/trystero-adapter.ts`, `trystero-local-strategy.ts`, `local-server.service.ts`, `local-network-host-election.service.ts`, `lan-discovery.service.ts`, `webrtc.service.ts`, `mqtt.service.ts` | Move → `archive/live-layer/` | R3 reference (§13). |
| `src/core/engine/network-manager.service.ts`, `file-transfer.service.ts`, `chunk-engine.service.ts`, `asset-prober.service.ts`, `presence.service.ts`, `src/core/interfaces/network.ts`, `src/core/interfaces/p2p-types.ts` | Move → `archive/live-layer/` | R3 reference; keeps transfer code for future P2P attachments. |
| `src/mqtt-patched.ts`, `src/cursor-extension.ts`, `src/ui/components/RoomView.svelte`, `src/ui/components/NetworkStatus.svelte` | Move → `archive/live-layer/` | Live-layer UI and MQTT patch; R3. |
| `tests/trystero-adapter.test.ts`, `webrtc.service.test.ts`, `mqtt.service.test.ts`, `local-server.service.test.ts`, `network-manager.test.ts` | Move → `archive/live-layer/tests/` | Tests of archived modules. |
| `tests/bidirectional-sync`, `binary-sync-repro`, `bootstrapper`, `conflict-resolution-loop`, `ghost-buffer`, `greedy-batcher`, `handle-remote-delete-race`, `healing-loop`, `leader-election.service`, `loro-document-hardening`, `loro-persistence`, `loro-tree-sync`, `mapping-storage`, `metadata-storage`, `multiplex-convergence`, `network-fault-tolerance`, `network-integration`, `note-blob-metadata`, `note-pulse`, `note-smoothness`, `repro-deletion-bug`, `repro-regression`, `s3-sync`, `slice2-integration`, `slice3-integration`, `sync-lifecycle-integration`, `sync-orchestrator-multiplex`, `trash-lifecycle`, `two-phase-sync`, `vault-reconciler` (`.test.ts`) and `tests/__helpers__/create-loro-service.ts` | Delete | Test deleted code or the old protocol. Their scenarios (delete races, trash, binary sync, bidirectional edits) are re-covered by the M1–M3 property and simulation tests. |
| `tests/env.test.ts`, `tests/__mocks__/obsidian.ts` | Keep / Modify | Mock gains `loadLocalStorage`/`saveLocalStorage`, `metadataCache.getFileCache`, `requestUrl`, and `vault.adapter`. |

### Documentation

| File | Action | Rationale |
|---|---|---|
| `docs/designs/serverless-sync-r1.md` | Create | This design. |
| `docs/designs/serverless-sync-design.md` | Modify | Add a line under the status banner linking to the R1 design. |
| `README.md` | Modify | Replace setup instructions (secret key, MQTT, LAN) with bucket setup, link QR, `Keep full copy`, `Free up space`, and R1 limits (no live sync, plaintext bucket). |
| `src/README.md`, `src/core/README.md`, `src/adapters/README.md`, `src/adapters/storage/README.md`, `src/adapters/obsidian/README.md`, `src/ui/README.md`, `src/ui/components/README.md`, `src/ui/components/views/README.md`, `src/ui/views/README.md`, `src/ui/utils/README.md`, `src/utils/README.md` | Modify | Update directory contracts to the new 5-subdirectory core (`model/`, `bridge/`, `sync/`, `history/`, `testing/`). |
| `src/core/engine/README.md`, `src/core/interfaces/README.md`, `src/core/reconciler/README.md`, `src/adapters/network/README.md`, `src/ui/components/sidebar/README.md` | Delete | Directories are empty after M2 removals. |
| `archive/live-layer/README.md` | Create | Explains what is archived, why, and that it does not build. |
| `CHANGELOG.md` | Modify | R1 entry: breaking change, no migration. |
| `manifest.json`, `versions.json`, `package.json` version | Modify | Bump to `0.2.0` (breaking change, no migration). |

### Verification Plan

*   **Compilation/Build**: `npm run build` (`tsc -noEmit` + esbuild production).
*   **Static Analysis & Linting**: `npm run lint` with `.eslintrc.cjs`; the `src/core/**` import ban must report zero violations.
*   **Unit Tests**: `npm test` — all `tests/core/**`, `tests/adapters/**`.
*   **Simulation / Property Tests**: `tests/sim/**` with at least 200 `fast-check` runs per property in CI and a fixed seed list for regressions. Exit checks per milestone as stated above.
*   **Node smoke test**: `npm run test:smoke`.
*   **Test Coverage Requirement**: ≥ 85% line coverage for `src/core/**` (`jest --coverage --collectCoverageFrom='src/core/**'`), excluding `src/core/testing/**`.
*   **Manual E2E (R1 exit)**: real desktop + iPhone on B2:
    1.  CUJ 1–2: set up, link by QR, tree visible on the phone with placeholders within 10 s.
    2.  Edits both ways arrive within `≤ 120 s` on the other device.
    3.  Kill the phone mid-edit; the edit arrives on desktop after relaunch (CUJ 5).
    4.  Same daily note created offline on both devices (CUJ 3): both converge to one file containing both edits with no `(Conflict` file and show the merge notice.
    5.  Agent appends to a fetched note with Obsidian closed (CUJ 4): on reopen, both the remote phone edit and the agent's append are present, History shows real timestamps with separate collated sessions (and `"Initial version"` for untimed genesis creates), and tags the append `"external edit"`.
    6.  Delete on desktop vs offline edit on phone (CUJ 7): on reconnect, the file is restored on both devices with the phone's edit and both show the restore notice.
    7.  `"Free up space"` on a folder, then reopen a file: freed files become placeholders on disk with a placeholder badge in the File Explorer, and reopening displays a fetching spinner badge while restoring full content without data loss.
    8.  Trigger compaction (via `"Compact now"` command / Sync tab button or automatic threshold) and confirm `mirror/` and `mirror/_index.json` in the B2 web console match live vault notes.
    9.  `"Export diagnostics"` on the phone produces `p2p-diagnostics-*.json` containing no plaintext note text or file names.

--------------------------------------------------------------------------------

*Drafted with EGM*
