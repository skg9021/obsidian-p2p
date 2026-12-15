# Serverless Sync R1: Bucket Sync and Correct Merges for One Person's Devices

*   **Author:** skg9021
*   **Status:** Proposed
*   **Date:** 2026-12-15
*   **Predecessors:** [serverless-sync-concepts-brief.md](serverless-sync-concepts-brief.md) (frozen; its Key Decisions win), [serverless-sync-design.md](serverless-sync-design.md) (frozen high-level design)
*   **Scope:** Release R1 = milestones M0–M3 of the brief's build plan. R2 (M4–M7: member list, collaboration, owner verification, deletion) and R3 (M8–M9: live layer, doorbell, orphan rescue) get separate design docs.

--------------------------------------------------------------------------------

## Overview

R1 replaces the plugin's current sync engine with one that lets **one person** use the same vault on several devices (typically desktop + phone). It costs \$0 and needs no server. After R1:

*   Every device merges changes itself with Loro (one Loro doc per note, plus one vault doc for the file tree). The plugin never creates a conflict file.
*   Devices exchange changes only through an S3-compatible bucket the user owns (Backblaze B2 free tier is the reference provider). Each device writes only files under its own folder in the bucket and never overwrites or deletes anything.
*   A new device starts from per-note snapshots plus a short tail of recent updates, not by replaying all history.
*   A newly linked device downloads only the file tree at first. Note and attachment content is fetched **on demand**, when the user opens the file (author decision, 2026-12-16). Files whose content hasn't been fetched yet are visible in the file tree but have no local content.
*   A plain-markdown copy of the vault (`mirror/`) sits in the bucket, so the backup can be read without the plugin.
*   Edits made to `.md` files on disk while Obsidian is closed (by the user or by an agent) are merged in at the next launch without overwriting anyone's changes.

R1 is deliberately **minutes, not seconds**: phone ↔ desktop changes arrive in about 1–2 minutes. The live layer (WebRTC, Nostr, LAN) is switched off in R1 and comes back in R3 on top of the same update format.

## The Problem

The current plugin meets neither of its two core goals, and the reasons are in the code:

1.  **Backups depend on one device being online (G1, partial).** Only the elected leader uploads, by overwriting one shared snapshot on a timer ([s3-sync.service.ts](../../src/adapters/storage/s3-sync.service.ts#L210-L215)). If no leader is online, nothing is backed up. If two devices both think they are leader, they overwrite each other's snapshot. The snapshot is a Loro binary, so it can't be read without the plugin.
2.  **Phone and desktop can't sync unless both are online at the same time (G2, not met).** Sync is peer-to-peer. Mobile operating systems suspend WebRTC/MQTT in the background, so the phone only syncs while both apps are open, unless the optional Firebase/Upstash mailbox is configured.
3.  **The plugin creates conflict files.** When two devices create the same path (for example, the same daily note made offline on phone and laptop), [conflict-resolver.ts](../../src/core/engine/conflict-resolver.ts#L147-L158) renames one to `"<name> (Conflict - <peer>)"`. The resolver writes this rename **into the shared CRDT**. Every device runs the resolver, and each device's "repair" syncs to the others, which can loop. The existing "Master Reset" command is a symptom of this.
4.  **Disk edits silently revert remote changes.** When a file changed on disk, the reconciler compares mtimes and, if the disk is newer, calls `setText(diskContent)` against the current CRDT head ([vault-reconciler.service.ts](../../src/core/reconciler/vault-reconciler.service.ts#L694-L712)). If remote changes were imported after the file was last written, this diff deletes them. That is data loss, not a merge. It hits agents editing files while Obsidian is closed, and anyone editing in another app.
5.  **Too many moving parts to test.** Five transports (LAN server, WebRTC, MQTT, Firebase/Upstash mailbox, S3) plus leader election. `src/core` imports `obsidian` in 9 files, so none of the merge logic can be tested in Node, which is why there is no multi-device test harness today.

**Proposed solution (R1):** throw away leader election, the mailbox and the overwritten snapshot. Replace them with a bucket that each device only adds to, a merge layer that computes the file tree from synced state without writing fixes back, and a disk bridge that merges disk edits against a stored base instead of the CRDT head. Before any of this, build a Node-runnable core and a simulated multi-device harness, so every merge rule is checked by property tests rather than manual testing on two phones.

## Goals

*   **G1 — Durable backup without a leader.** Every edit made on any device is in the bucket within about 2 minutes of the edit while the app is in the foreground with a network connection (10 s after the last keystroke, at most 60 s during continuous typing, plus once when the app goes to background). No single device has to be online for another device's edits to be backed up.
*   **G2 — Same vault on phone and desktop, merged automatically.** With both devices on the same bucket, an edit on one appears on the other within about 2 minutes (one write delay + one 60 s poll), including when the other device was asleep or off at the time of the edit. Concurrent offline edits to the same note merge at character level.
*   **G3 — No conflict files, ever.** None of the following create a second file or a conflict file, and none lose text: concurrent edits, same-path creates, delete vs edit, rename vs rename, two different notes ending up at the same path, and renames or deletes done outside Obsidian. Behaviour for each case is the A1–A5 rules from the brief, computed from synced state and never written back into the CRDT.
*   **G4 — Disk edits merge, never revert.** An edit made on disk (while Obsidian runs or while it's closed) is merged against the content last written to or read from that file (the stored base), so it never removes changes that arrived from other devices in the meantime. A file whose content hasn't been fetched yet is never read as an edit: whatever stands in for it on disk is excluded from merging.
*   **G5 — Nothing is lost when a phone is killed.** Each local change is saved to a local outbox (IndexedDB) before upload and removed only after the bucket confirms the write. A device killed mid-edit uploads the pending changes at next launch.
*   **G6 — Fast setup of a new device, content on demand.** A fresh device downloads one manifest, the vault doc snapshot (file tree + registry) and the update tail for the vault doc, then shows the full file tree. It downloads a note's snapshot plus that note's update tail only when the note is opened, and an attachment's blob only when it is opened or embedded in an opened note. It never downloads the full history of update files.
*   **G7 — Readable backup.** `mirror/` in the bucket holds a plain `.md` copy of every note, matching the latest manifest.
*   **G8 — Failures are visible, including on phones.** The status bar shows "Backed up N s ago / N changes not backed up", bucket errors appear as notices, a "Check bucket" command reports permission/versioning/lifecycle problems, and "Export diagnostics" writes a local log buffer (note text removed) to a file.
*   **G9 — A testable core.** `src/core` has no `obsidian` imports (enforced by lint and a Node smoke test in CI). A simulated harness runs 3+ devices against an in-memory bucket with dropped, reordered, duplicated and crashed operations and checks that all devices end with identical content hashes.

## Non-Goals

*   **Collaboration with other people.** The signed member list, invites, per-person bucket keys, authors in history and Remove are R2 (M4–M5). In R1, every device belongs to one person.
*   **Deleting anything from the bucket.** No garbage collection, no cleanup of old update files or snapshots, no lifecycle-driven purge. R1 only ever adds files. Verified deletion is R2 (M6–M7). Consequence: bucket usage grows by roughly tens of MB per device per 6 months until R2 ships.
*   **Owner verification of snapshots.** In R1, a new device trusts any manifest written by one of the same person's devices. Owner countersigning is M6.
*   **Seconds-level sync and any live transport.** WebRTC, Nostr signaling, the LAN server, cursors and presence are switched off in R1 and return in R3 (M8). This includes P2P attachment transfer: attachments travel only through the bucket.
*   **Doorbell and orphan rescue.** R3 (M9). In R1 a device uploads only its own changes, and since there is no live layer, there are no other devices' changes it could hold that aren't already in the bucket.
*   **A complete vault on disk on every device.** With on-demand content, a device holds only the files the user has opened. Obsidian search, backlinks, graph, tags and plugins such as Dataview see only fetched files. This knowingly departs from the brief's Ideal Final Result ("every device's vault folder is always the correct, fully merged plain-markdown vault") for devices that haven't fetched everything.
*   **Migration from the current design.** There are no existing users (brief decision 12). R1 is a clean break: no data or settings migration code, old bucket layouts are ignored. Every bucket object carries a format header from day one so later releases can evolve the format.
*   **Encryption of bucket contents.** Phase 2. R1 objects are signed but stored in plaintext, and the mirror is plaintext.
*   **A headless runner or agent API.** Later. R1 only guarantees the core can run in Node (needed for the harness anyway).
*   **Paid infrastructure or any hosted sync server.** Never.
*   **Per-folder permissions.** Never in this series.

## Open Questions

*   **Background pre-fetch for offline use.** Opening an unfetched file while offline can only show the placeholder. Whether R1 pre-fetches recently changed or recently opened files in the background (short of `Keep full copy`) is open. Default if undecided: no pre-fetch in R1.
*   **What happens to the existing sync UI during R1.** History view, sidebar and settings reference transports that R1 switches off. Which screens are removed, hidden or kept is settled in the Detailed Implementation.
*   **Stale mirror files.** R1 never deletes bucket objects, so `mirror/<old path>.md` stays after a note is renamed or deleted. R1 lists live paths in `mirror/_index.json`; actual cleanup of stale mirror files is R2 (M7).

### Decisions recorded during drafting (2026-12-16)

| # | Decision |
|---|---|
| D1 | Scope of this doc is R1 (M0–M3). R2 and R3 get separate docs. |
| D2 | A newly linked device fetches note and attachment content on demand. |
| D3 | R1 trust: self-proving device IDs only (`deviceId` = hash of the device's public key). No device list or member log in R1; the member log stays in M4 and builds on top of this. R1 is not expected to ship to production before R2. |
| D4 | Unfetched files appear as placeholder files on disk, for notes and attachments. |
| D5 | Per-device `Keep full copy` setting, off by default on every platform. |
| D6 | A manual `Free up space` command turns chosen files back into placeholders, only after confirming their local changes are in the bucket. No automatic eviction. |
| D7 | A device discards incoming updates for notes it hasn't fetched. Opening a note downloads its snapshot and re-downloads the batches written since that snapshot. |
| D8 | Sidebar in R1: History tab plus a rewritten Sync tab (backup status, download queue, quarantine). The Rooms tab is removed. |
| D9 | Supersedes design §5: live-layer code, including MQTT, is archived uncompiled in `archive/live-layer/`, and the `mqtt`/`trystero` packages are removed. R3 restores what it reuses. |
| D10 | Supersedes brief §B for R1: `file-transfer.service.ts` is archived uncompiled as reference. R3 rebuilds it behind the transport-independent session. |
| D11 | Supersedes design §6 for R1: stale mirror files are not deleted until M7. `mirror/_index.json` lists the live paths. |
| D12 | R1 latency target is about 2 minutes (60 s write cadence + 60 s poll). About 1 minute arrives with the R3 doorbell; this supersedes the brief's "about a minute" for R1. |

## Critical User Journeys (CUJs)

### CUJ 1: Set up the first device

*   **Given**: A vault on the desktop, a B2 account, and a bucket with versioning on.
*   **When**: The user enters the bucket endpoint, bucket name and application key in settings and runs "Check bucket".
*   **Then**: The check reports read/write/list permission, versioning state and lifecycle state. The plugin creates a random vault ID, writes the first update batch and a manifest with snapshots for every note, and writes `mirror/`. The status bar shows "Backed up N s ago".

### CUJ 2: Link a phone and sync both ways

*   **Given**: CUJ 1 is done. The phone has Obsidian and the plugin installed and an empty vault folder.
*   **When**: The user shows the link QR on the desktop and scans it on the phone.
*   **Then**: The phone reads the newest manifest, downloads the vault doc snapshot and its update tail, and shows the full file tree within seconds, without downloading any note content. When the user opens a note, the phone downloads that note's snapshot and update tail and shows it. An edit on either device to a note the phone has fetched then appears on the other within about 2 minutes while both apps are in the foreground.

### CUJ 3: Same daily note created offline on both devices

*   **Given**: Phone and desktop are both offline. Neither has today's daily note.
*   **When**: Both create `Daily/2026-12-15.md` from the same template, then reconnect.
*   **Then**: Both devices end with one file `Daily/2026-12-15.md`. If the template content was byte-identical, it appears once. If it differed (e.g. a timestamp), both versions appear in one note in the same order on both devices, and history shows "Merged: created on 2 devices". No conflict file exists.

### CUJ 4: Agent edits while Obsidian is closed

*   **Given**: The desktop has Obsidian closed and has fetched `Ideas.md` before (it is on disk with real content). The phone edited `Ideas.md` and the change is in the bucket. The desktop has not seen it yet.
*   **When**: An agent appends a paragraph to `Ideas.md` on the desktop disk, then the user opens Obsidian.
*   **Then**: The desktop imports the phone's change from the bucket and merges the agent's paragraph against the stored base. The final file contains both the phone's edit and the agent's paragraph. History marks the agent's change as "external edit".

### CUJ 5: Phone killed mid-edit

*   **Given**: The phone is in the foreground with a bucket connection.
*   **When**: The user types a paragraph and iOS kills the app before the next upload.
*   **Then**: On next launch the phone finds the change in its local outbox and uploads it. The desktop receives it on its next poll.

### CUJ 6: Open a note that hasn't been fetched

*   **Given**: The phone was linked via CUJ 2 and has never opened `Projects/Roadmap.md`, which embeds `diagram.png`.
*   **When**: The user taps `Projects/Roadmap.md` while online, then again later while offline after the app restarted.
*   **Then**: Online: the note opens after its snapshot and tail download, and `diagram.png` downloads and renders. From then on the note stays current. Offline before ever fetching: the plugin shows "Not downloaded yet — connect to fetch" instead of empty content, and nothing is written to the bucket.

### CUJ 7: Delete on one device, edit on the other

*   **Given**: Both devices have `Plan.md`.
*   **When**: The desktop deletes `Plan.md` while the phone, offline, edits it. Then the phone reconnects.
*   **Then**: `Plan.md` is restored on both devices with the phone's edit, and both show a notice: "Plan.md was restored because it was edited on another device after being deleted."

## Technical Plan (Architecture)

### 1. Shape of the system

R1 splits the plugin into a **core** that has no `obsidian` imports and runs in Node, and **adapters** that connect the core to Obsidian and to S3. Every sync path goes through the bucket. No live transport is wired.

```mermaid
flowchart TB
    subgraph Obsidian["Obsidian adapters (src/adapters/obsidian)"]
        W["Vault watcher + file-open hook"]
        FS["Vault filesystem"]
        UI["Status bar, notices, commands, settings, link QR"]
    end
    subgraph Core["Core (src/core) - no obsidian imports"]
        M["Vault model: vault doc + note docs"]
        V["Tree view (pure)"]
        B["Disk bridge (3-way, placeholders, renames)"]
        C["Content fetcher (on demand, full copy, free up space)"]
        O["Outbox"]
        U["Uploader"]
        P["Poller"]
        K["Compactor + mirror writer"]
        F["Envelope (format header + signature)"]
        I["Device identity"]
        D["Diagnostics: log buffer, backup status"]
    end
    subgraph Store["ObjectStore interface"]
        S3["S3 adapter (requestUrl)"]
        MEM["In-memory store (tests, harness)"]
    end
    W --> B
    B --> M
    M --> V
    V --> B
    B --> FS
    W --> C
    C --> M
    M -- "local updates" --> O
    O --> U
    U --> F
    P --> F
    F --> I
    U --> Store
    P --> Store
    C --> Store
    K --> Store
    P --> M
    K --> M
    D --> UI
```

**Data flow for a local edit:** the user edits a note → the editor writes the file → the watcher hands the change to the disk bridge → the bridge applies it to the note's Loro doc → Loro's `subscribeLocalUpdates` delivers exactly the bytes of that local commit → the outbox stores them in IndexedDB → the uploader packs all pending outbox entries into one signed batch and writes it to `updates/<deviceId>/<seq>` → on confirmed write, the outbox entries are deleted.

**Data flow for a remote edit:** the poller lists `updates/` prefixes since the last key seen → downloads new batches → verifies each envelope → imports the parts for the vault doc and for fetched notes (D7: parts for unfetched notes are dropped) → the tree view is recomputed → the disk bridge writes changed files and placeholders.

### 2. Vault model

The model keeps today's split of **one vault doc** plus **one Loro doc per note**, but changes how notes are identified and how the tree records deletes.

**Doc ID (A2).** `docId = base32(sha256(vaultId ‖ NFC(path) ‖ n))[0..26]`. `n` starts at 0 and increases while that ID is already used in the registry by a different note that isn't deleted. Two offline devices with the same registry pick the same `n`, so they create the same doc. Today the note ID is the Loro tree node ID (`counter@peer`), which differs on every device; that is the root cause of the same-path conflict.

**Vault doc containers:**

| Container | Type | Content |
|---|---|---|
| `tree` | `LoroTree` | One node per file-tree entry. Node data: `{ name, docId?, kind: 'file' \| 'folder' }`. Two devices creating the same note create two tree nodes with the same `docId`; the view shows them as one file. |
| `registry` | `LoroMap<docId, LoroMap>` | Per note: `{ kind: 'md' \| 'binary', blobHash?, size?, createdLamport, deleted?: { lamport, peer, noteVV }, lastEdit: LoroMap<peerId, counter> }`. |

*   **Soft delete (A3).** Deleting a note does not call `tree.delete`. It writes `registry[docId].deleted = { lamport, peer, noteVV }`, where `noteVV` is the note version vector the deleting device had seen (for an unfetched note: the highest `lastEdit` counters it had seen).
*   **`lastEdit` (A3 on devices without the note).** Each local note commit also sets `registry[docId].lastEdit[myPeerId] = <counter after the commit>`. Each peer only writes its own key, so concurrent edits never overwrite each other. This is part of the edit itself, not a repair, so it doesn't violate A1. It lets a device that hasn't fetched the note (D2) still decide whether an edit happened after the delete.
*   **Binary files** keep today's content addressing: `blobHash` is the sha256 of the bytes, and the bytes live at `blobs/<blobHash>`.

**Note doc:** unchanged — one `LoroText` named `text`.

**Deterministic first content (A2).** When a device creates a note from existing content (a new file, or a file found on disk), it builds the initial insert in a fresh Loro doc whose peer ID is `genesisPeer = u64(sha256("genesis" ‖ docId ‖ content))` and imports that update into the real doc. Two devices that create the same doc with byte-identical content produce byte-identical operations with the same IDs, so Loro keeps one copy. Different content produces two genesis peers, and Loro orders the two inserts by peer ID, identically on every device. Readers accept a genesis peer only if its operations are a single insert at position 0 with no dependencies and its peer ID equals the recomputed hash.

### 3. Tree view (A1, A3, A4) — a pure function

`computeView(vaultDoc, previousView?) → { entries: Map<diskPath, ViewEntry>, notices: Notice[] }`. It reads the vault doc and **never writes to it**. Every device computes the same view from the same state. It runs after every import and every local tree change, and the disk bridge writes the difference between the old and new view to disk.

Steps:

1.  Walk `tree`. For each node with a `docId`, look up `registry[docId]`.
2.  **Visibility (A3).** A note is visible if it has no `deleted` record, or if any `lastEdit[peer]` is greater than the counter for that peer in `deleted.noteVV` (an edit the deleter hadn't seen). A note made visible this way produces the notice "`<name>` was restored because it was edited on another device after being deleted."
3.  **Same doc, several tree nodes (A2 counterpart).** Nodes with the same `docId` under the same parent collapse into one entry. The node with the lowest `(createdLamport, peer)` supplies the name. Notice: "Merged: created on 2 devices."
4.  **Name collisions (A4).** Group visible entries under one parent by `lowercase(NFC(name))`. In a group with different `docId`s, the entry with the lowest `(createdLamport, peer)` keeps the name and the others get `Name (2).ext`, `Name (3).ext`, in order. The suffix exists only in the view, so it disappears on every device once one note is renamed.
5.  **Folders** are visible if they contain a visible entry or were created explicitly and not deleted.

`ViewEntry = { diskPath, docId, kind, blobHash?, fetched: boolean }`. `fetched` comes from local state (D2), so it is the one per-device input to the view. It only decides whether the bridge writes content or a placeholder.

The current `ConflictResolver` and the conflict-path code in `VaultReconciler` (which write renames and deletes into the CRDT) are deleted.

### 4. Disk bridge (G4, A5, D4)

The bridge owns all reads and writes of vault files. It keeps a **base** per path in IndexedDB (`bases` store):

```text
Base { path, docId, kind, hash /* sha256 of bytes last written or read */,
       frontier? /* note frontier at that moment, md only */,
       placeholder: boolean }
```

**CRDT → disk.** For each changed view entry: if `fetched`, write the note text or blob bytes; otherwise write the placeholder. Update the base. The write is registered with the watcher's ignore-set so it doesn't come back as a local edit (same mechanism as today, `obsidian-vault-watcher.ts`).

**Disk → CRDT (3-way merge).** When the watcher reports a change, or at startup for files whose mtime/size changed since the last session:

1.  Read the file and hash it. If the hash equals the base hash, stop.
2.  If the base is a placeholder: fetch the note first (§6), then continue with base text = placeholder text. The user's change to the placeholder is applied on top of the real content.
3.  If the note's current frontier equals `base.frontier`, apply `text.update(diskText)` directly.
4.  Otherwise (remote changes arrived after the file was last written): `fork = doc.forkAt(base.frontier)`, give the fork a fresh random peer ID (a **bridge peer**), apply `fork.getText('text').update(diskText)`, export the fork's new ops and import them into the main doc. Loro merges them as concurrent edits, so the remote changes survive. The bridge peer ID is declared in the next batch header (§7) like any other peer this device uses. A fresh peer is required: reusing the device's main peer ID would collide with counters the main doc has already used past `base.frontier`.
5.  Commit with `setNextCommitMessage("external edit")` when the change didn't come from the Obsidian editor (detected by the editor not having the file open, or by a startup scan). History shows the tag (brief decision 22).

**Renames and deletes outside Obsidian (A5).** At startup and on each batch of watcher events: collect paths that disappeared and paths that are new. A new path whose hash equals exactly one disappeared path's base hash is a rename (tree move, same `docId`, history kept). If several bases match, or none, it's a delete (soft delete, §2) plus a create. No similarity threshold.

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
*   The local `bases` store, not the content, is the source of truth for "this file is a placeholder". A real zero-byte attachment is therefore never mistaken for a placeholder.
*   A placeholder is never read into the CRDT, never uploaded and never written to the mirror.

### 5. Device identity (D3)

*   **Vault ID:** 128 random bits (base32), created when the first device sets up the bucket and stored in the plugin's `data.json` (it belongs to the vault, not to the device). Today's `vaultId` (`app.appId`) is per install and isn't shared, so the link QR now carries the vault ID.
*   **Device key:** Ed25519 via `@noble/curves`, created on first run and stored with `app.saveLocalStorage` (per device, never in the vault folder).
*   **Device ID:** `base32(sha256(publicKey))[0..16]`. A batch under `updates/<deviceId>/` is accepted only if it is signed by a key whose hash is that `deviceId` (self-proving, D3).
*   **Loro peer IDs:** the main peer ID is made with `crypto.getRandomValues` and stored with `app.saveLocalStorage`, replacing the `Math.random()` value in localStorage (`loro-identity-manager.ts:37-49`). Every batch header lists the peer IDs the batch's ops use (main, bridge peers, genesis peers). Readers enforce:
    *   every op in the batch uses a declared peer ID;
    *   a non-genesis peer ID belongs to the first device that declared it (by bucket key order, `deviceId/seq`). A batch whose ops use a peer ID already claimed by another device is quarantined, and diagnostics report it. This stops one existing device from writing as another, which signatures alone don't prevent.
*   **Clone detection:** the uploader keeps a local record of the `seq`s it wrote. If the poller finds a batch under its own `deviceId` with a `seq` it didn't write, the vault folder was copied with its local storage, or the device is otherwise duplicated. The device stops uploading, creates a new device key and peer ID, and shows a notice. Pending outbox entries are re-exported under the new identity.
*   **Limit (accepted for R1, D3):** anyone with bucket credentials can create a new device ID and add edits. The member log in M4 closes this.
*   **`secretKey` is removed in R1.** Nothing uses it once the live layer is off. R3 brings back a separate vault secret for signaling.

### 6. Content on demand (D2, D5, D6, D7)

The **content fetcher** in core owns the per-device `fetched` set (IndexedDB `fetched` store: `docId → { fetchedAt, snapshotHash }`).

*   **Fetch a note:** read the merged manifest entry for the doc (§8), download `snapshots/docs/<docId>/<hash>`, then download every batch with `seq > covered[deviceId]` for each device in that entry's covered vector, import the parts for this doc, mark it fetched, and let the bridge replace the placeholder. Batches already downloaded in the current session are taken from an in-memory cache (bounded LRU), not fetched again.
*   **Triggers:** Obsidian's `file-open` event on a placeholder; opening a note fetches every attachment the note embeds (from Obsidian's metadata cache, in the adapter); editing a placeholder (§4 step 2).
*   **`Keep full copy` (D5):** a background queue fetches every unfetched doc and blob, two at a time, while the app is in the foreground. Progress shows in the status bar.
*   **`Free up space` (D6):** for each selected note, check that its outbox is empty and its local frontier is covered by confirmed uploads, then drop its local doc and base and write the placeholder. Files that fail the check are listed and skipped.
*   **Fetched notes stay current:** the poller imports every batch part for fetched docs.
*   **Offline:** opening a placeholder offline leaves the placeholder text visible. The notice says "Connect to fetch."

### 7. Bucket format and envelope

```text
<vaultId>/
  updates/<deviceId>/<seq>                     one signed batch of this device's own changes
  snapshots/docs/<docId>/<sha256>              Loro snapshot of one doc (content-addressed)
  snapshots/manifest/<deviceId>/<n>            signed manifest written by that device
  blobs/<sha256>                               attachment bytes
  mirror/<diskPath>                            plain copy of each note (from the view)
  mirror/_index.json                           live mirror paths at the last compaction
  vault.json                                   { formatVersion, vaultId, createdAt } written once
```

`<seq>` and `<n>` are zero-padded to 12 digits so keys sort in order and `StartAfter` works. All prefixes except `mirror/` and `blobs/` hold enveloped objects.

**Envelope (every signed object, from day one):**

```text
magic "OP2P" | u8 envelopeVersion = 1 | u32 headerLen | header (msgpack) | payload | u32 sigLen | Ed25519 signature
header = {
  kind: 'batch' | 'snapshot' | 'manifest',
  formatVersion: 1, minReaderVersion: 1,
  pluginVersion, loroVersion, encrypted: false,
  vaultId, deviceId, publicKey, seq?, createdAt,
  peers?: string[],                     // batch only: peer IDs used
  parts?: { docId, offset, length }[]   // batch only: one Loro update per doc
}
signature covers: magic..payload (exact bytes)
```

A reader that sees `minReaderVersion` above its own version goes **read-only**: it imports nothing it can't parse, never compacts, never writes a manifest, and shows "Update the plugin to keep syncing."

**Writes are create-only.** Each upload sends `If-None-Match: *`. If the provider rejects the header as unsupported, the uploader falls back to a `HEAD` check before `PUT` and records that in "Check bucket". On `412 Precondition Failed` it relists its own prefix and retries with the next `seq`.

**Next `seq`** = max(local high-water mark, highest key from listing its own prefix) + 1. Listing covers the case where iOS cleared local state.

### 8. Durable layer: upload, poll, catch-up, compaction

**Upload cadence (design §5):** write 10 s after the last edit, at most once per 60 s during continuous typing, and once when the app goes to the background. One batch contains every pending outbox entry (any number of docs). Attachments: `PUT blobs/<sha256>` (create-only) before the batch that references them.

**Poll:** while the app is in the foreground, every 60 s plus on launch and resume:

1.  `ListObjectsV2(prefix=updates/, delimiter=/)` to discover device prefixes (one request).
2.  For each device prefix, `ListObjectsV2(prefix=updates/<deviceId>/, StartAfter=<last key seen>)`.
3.  Download, verify, import. Parts for the vault doc and fetched notes are imported; other parts are dropped (D7).

**Manifest:**

```text
manifest payload = {
  docs: { [docId]: { snapshot: sha256, vv: VersionVector, covered: { [deviceId]: seq } } }
}
```

A device writes a manifest only for the docs it compacted; the vault doc is always included.

**Merged manifest view.** Readers list `snapshots/manifest/<deviceId>/` for every device, take the newest manifest per device, and merge per doc. For each doc, if one entry's `vv` includes the other's, take it. If two entries are concurrent, download both snapshots and import both; Loro merges them. This replaces "take the newest manifest", which isn't defined across devices (brief blocker 4).

**Catch-up of a fresh device (G6):** merged manifest → vault doc snapshot → batches after the vault doc's `covered` vector → compute view → write placeholders for every file (D4). Notes are fetched on demand (§6).

**Compaction (no deletion in R1):**

*   **Who:** any device, for the docs it holds current (fetched and imported up to the latest listed batch). The vault doc is held current by every device.
*   **When:** when more than 200 batches have built up since the newest manifest entry for the vault doc, or once a day, while in the foreground on Wi-Fi (or on desktop).
*   **How:** for each changed doc, `export({ mode: 'snapshot' })`, `PUT snapshots/docs/<docId>/<sha256>` (create-only, skipped if it exists), then write the manifest **last**.
*   Nothing is deleted. Old batches and snapshots stay until R2 (M7).

**Mirror (brief decision 10):** the compacting device writes `mirror/<diskPath>` for every note it compacted whose text changed, using the view's disk path, and rewrites `mirror/_index.json`. Placeholders are never mirrored. Old mirror paths stay until R2.

### 9. Outbox (G5)

IndexedDB store `outbox`: `{ id, docId, bytes, createdAt }`. Each `subscribeLocalUpdates` callback appends one entry **before** the edit is acknowledged as saved. The uploader reads all entries, builds one batch, uploads it, and deletes those entries only after the `PUT` succeeds. At startup, a non-empty outbox triggers an immediate upload. Because the outbox holds only local updates (from `subscribeLocalUpdates`), a device never re-uploads changes it received from other devices (brief E2).

### 10. Diagnostics and status (G8)

*   **Backup status:** `lastConfirmedUploadAt` and `outbox.count` → status bar "Backed up 40 s ago" / "3 changes not backed up". A persistent warning appears when the oldest outbox entry is more than 10 minutes old while online.
*   **Bucket errors:** each failed request produces a notice with the operation and HTTP status, rate-limited to one per minute per kind.
*   **Check bucket** command: tests list, put, get and create-only support; reads versioning and lifecycle settings where the provider exposes them (B2 does); reports each as pass/fail/unknown.
*   **Log buffer:** a ring buffer of the last 5,000 log lines in memory, flushed to IndexedDB every 30 s. `Export diagnostics` writes it, with note text and file names replaced by hashes, plus device ID, versions, outbox count, quarantine list and last poll result, to `p2p-diagnostics-<timestamp>.json` in the vault root.
*   **Quarantine:** batches that fail verification or peer-ID rules are recorded with the reason, not imported, and re-checked after each poll.

### 11. Core boundary (G9)

*   `src/core/**` must not import `obsidian`, `svelte`, `src/adapters/**`, `src/ui/**` or `src/settings.ts`. Enforced by an ESLint `no-restricted-imports` rule (the repo has no ESLint config today) and a CI step.
*   A Node smoke test imports the core entry point in plain Node (no `obsidian` mock) and runs one sync round between two in-memory devices.
*   Platform needs are injected through interfaces: `ObjectStore`, `LocalStore` (IndexedDB wrapper), `Clock`, `Random`, `DiskPort` (read/write/list/stat/hash), `Logger`.

### 12. Simulation harness (M0)

`tests/sim/` runs N simulated devices, each with its own core instance, an in-memory `LocalStore` and a `DiskPort` backed by a Map, all sharing one in-memory `ObjectStore`. A seeded scheduler injects faults: dropped requests, reordered and duplicated list results, delayed visibility of new objects, crashes between outbox write and upload, and crashes between snapshot upload and manifest write. Exit check: after quiescence, every device's view and every fetched note have identical content hashes, there are no files matching `(Conflict`, and no text typed by any device is missing. Property tests (fast-check) generate random sequences of creates, edits, renames, deletes, external disk edits, fetches and `Free up space`.

### 13. What R1 removes, keeps unwired, or keeps

| Category | Files | Reason |
|---|---|---|
| **Deleted** | `conflict-resolver.ts`, `leader-election.service.ts`, `sync-orchestrator.ts`, `s3-sync.service.ts`, `s3-fallback.service.ts`, `mailbox-sync-orchestrator.ts`, `firebase-sync.service.ts`, `upstash-redis-sync.service.ts`, `redis-transport.ts`, `config-sharing.service.ts`, `security.ts`, `mailbox-backend.interface.ts` | Replaced by the new model, or depend on `secretKey` and the old protocol. Git keeps the history. |
| **Archived** (moved to `archive/live-layer/` at the repo root, outside `src/`, so neither `tsc` nor esbuild sees them) | Trystero adapters, `trystero-local-strategy.ts`, `local-server.service.ts`, `local-network-host-election.service.ts`, `lan-discovery.service.ts`, `webrtc.service.ts`, `mqtt.service.ts`, `mqtt-patched.ts`, `network-manager.service.ts`, `file-transfer.service.ts`, `chunk-engine.service.ts`, `asset-prober.service.ts`, `presence.service.ts`, `cursor-extension.ts` | Needed again in R3 (M8) as reference code. They import modules R1 deletes (`sync-orchestrator.ts`, `s3-sync.service.ts`, `settings.ts` fields), so keeping them compiling would mean keeping the old protocol alive. R3 restores what it reuses. MQTT stays archived after R3 (decision 4). |
| **Rewritten** | `loro-core.ts`, `doc-repository.service.ts`, `vault-reconciler.service.ts` → disk bridge, `loro-identity-manager.ts` → device identity, `tree-index.service.ts` → tree view, `indexed-db.provider.ts` (new stores), `bootstrapper.ts`, `main.ts`, settings | New model and boundary. |
| **Kept** | History view and collator (with the `ui/loroStore` type moved into core), `logger.ts` (gains the buffer), `obsidian-http-handler.ts` (used by the S3 adapter), `vault-filter.ts` | Still valid. |

## Alternatives Considered

### Alternatives for the whole system (from the brief)

#### Alternative A: Self-hosted LiveSync on Backblaze B2

*   **Pros**: Ready-made, \$0 with B2, mature.
*   **Cons**: Merges line by line and falls back to manual conflict resolution when edits overlap. Agents only merge while Obsidian runs.
*   **Reason for Rejection**: Rejected by author: violates G3 (no conflicts shown to anyone).

#### Alternative B: Remotely Save, Syncthing or Obsidian Git

*   **Pros**: \$0, simple, files stay plain.
*   **Cons**: Newer-file-wins, `.sync-conflict` files, or manual merge conflicts. The Syncthing client on iOS is paid.
*   **Reason for Rejection**: Rejected by author: conflict files or manual merges violate G3.

#### Alternative C: Relay.md or Peerdraft

*   **Pros**: CRDT-based, merges without conflicts.
*   **Cons**: Depend on hosted third-party servers.
*   **Reason for Rejection**: Rejected by author: violates the "no hosted sync server" constraint.

#### Alternative D: An always-on hub (a VM, or Cloudflare Durable Objects)

*   **Pros**: One place that is always online. Simplest consistency model. Seconds-level sync without NAT traversal.
*   **Cons**: Costs money or depends on a hosted service.
*   **Reason for Rejection**: Rejected by author: violates the \$0 / no-server constraint.

#### Alternative E: Peer-to-peer first, bucket only when peers are offline

*   **Pros**: Fewer bucket requests.
*   **Cons**: Edits made during P2P sessions never reach the bucket, so G1 fails. Switching modes adds "is that device online?" edge cases.
*   **Reason for Rejection**: Rejected by author: breaks G1. R1 goes further and uses only the bucket. R3 adds the live layer carrying the same bytes, so no mode switch is ever needed.

#### Alternative F: Poll the bucket every few seconds

*   **Pros**: Faster sync with no live layer.
*   **Cons**: About 10,000 list requests per device per day at a 3 s interval. That exceeds the old B2 daily cap, and the R2 Class A budget when there are several devices.
*   **Reason for Rejection**: Rejected by author: breaks free-tier request limits. R1 accepts about 2 minutes, and R3 adds seconds-level sync through the live layer and the doorbell.

#### Alternative G: One shared snapshot overwritten by an elected leader (today's design)

*   **Pros**: One object, so catch-up is simple.
*   **Cons**: Two leaders overwrite each other. Nothing is backed up while no leader is online. Leader election mixes transport IDs with Loro IDs (`leader-election.service.ts:78-99`).
*   **Reason for Rejection**: Rejected by author: leads to data loss and breaks G1.

#### Alternative H: MLS group encryption (OpenMLS)

*   **Pros**: A standard for group key management.
*   **Cons**: Built for large groups with frequent membership changes. Heavy for fewer than 20 members.
*   **Reason for Rejection**: Rejected by author: disproportionate. Out of R1 scope anyway (no encryption in R1).

#### Alternative I: A plain synced folder (iCloud Drive, Google Drive, Dropbox, Syncthing) or a free Git repo as the durable layer

*   **Pros**: \$0 with no S3 setup. Many users already have one of these.
*   **Cons**: Behaviour differs per provider: sync delay, how conflicts on the provider's side are handled, and file-count limits. Plugins can't reliably reach these folders from mobile WebViews.
*   **Reason for Rejection**: Not selected for R1 (raised by reviewers and left open in the brief). The `ObjectStore` interface (§11) keeps this possible later.

#### Alternative J: Encrypted Nostr events as a short-term mailbox

*   **Pros**: Free, needs no bucket.
*   **Cons**: Relays don't guarantee how long they keep events. Needs encryption, which is phase 2.
*   **Reason for Rejection**: Not selected (left open in the brief). Nostr is used only for signaling and the doorbell in R3.

### Alternatives for R1-specific decisions

#### Alternative K: Download the whole vault when a device is linked (instead of D2)

*   **Pros**: Every device holds the complete vault on disk, so search, backlinks, Dataview and agents work everywhere. No placeholders, no fetch path.
*   **Cons**: Slow over mobile data for large vaults, and uses phone storage. Each new device downloads the whole vault from B2.
*   **Reason for Rejection**: Rejected by author: on-demand content chosen to keep linking fast and phone storage small.

#### Alternative L: Download notes right away and attachments in the background (instead of D2)

*   **Pros**: Search and links work at once. Large binaries download lazily.
*   **Cons**: A download queue and a pending state for attachments.
*   **Reason for Rejection**: Rejected by author in favour of full on-demand content.

#### Alternative M: A minimal signed device log in R1 (instead of D3)

*   **Pros**: Leaked bucket credentials alone couldn't inject edits. Loro peer IDs would be tied to device keys from R1. M4 would extend this format.
*   **Cons**: Pulls the log code, its tests, and rollback/deletion handling from R2 into R1.
*   **Reason for Rejection**: Rejected by author: R1 isn't expected to ship to production before R2, so the extra security brings no production benefit. Self-proving IDs are kept by M4, so nothing is thrown away.

#### Alternative N: Trusted keys carried in the link QR (instead of D3)

*   **Pros**: Trust starts from a physical scan, and no shared log file is needed.
*   **Cons**: Needs a merge rule for key lists published by different devices. Devices linked from different parents trust each other late.
*   **Reason for Rejection**: Rejected by author: the work would be thrown away once the M4 member log arrives.

#### Alternative O: No file on disk until it's downloaded (instead of D4)

*   **Pros**: Everything on disk is real content. The disk bridge and agents need no special cases.
*   **Cons**: Wiki links look unresolved, and clicking one creates an empty note, so the plugin would have to intercept that. When interception misses, a renamed note can end up with a " (2)" duplicate.
*   **Reason for Rejection**: Rejected by author in favour of placeholder files.

#### Alternative P: Placeholders for notes only, nothing on disk for attachments (instead of D4)

*   **Pros**: Keeps the link graph without fake binary files.
*   **Cons**: Needs both placeholder detection and create-interception.
*   **Reason for Rejection**: Rejected by author: two mechanisms for one problem.

#### Alternative Q: `Keep full copy` on by default on desktop (instead of D5)

*   **Pros**: Desktops become complete vaults by default, so agents and search work there without setup.
*   **Cons**: Every new desktop downloads the whole vault.
*   **Reason for Rejection**: Rejected by author: off everywhere by default. Users who run agents turn it on. The trade-off is that agents on a newly linked desktop see placeholders until someone does.

#### Alternative R: Automatic eviction of files not opened for N days (instead of D6)

*   **Pros**: Phone storage stays bounded with no user action.
*   **Cons**: Needs a timer and a last-opened record. Turns files the user expected to have offline back into placeholders.
*   **Reason for Rejection**: Rejected by author: manual `Free up space` only.

#### Alternative S: Keep incoming updates for unfetched notes locally (instead of D7)

*   **Pros**: Opening a note needs one snapshot download. No batches are downloaded again.
*   **Cons**: Phone storage grows with edits to notes it hasn't downloaded, until a newer snapshot covers them.
*   **Reason for Rejection**: Rejected by author: no local storage for unfetched notes. The cost is more downloads when a note with a long update tail is opened.

#### Alternative T: One bucket folder per note for updates (instead of D7)

*   **Pros**: A device downloads only updates for notes it holds.
*   **Cons**: One upload per changed note per push, and one listing per held note per poll. That breaks the request budget.
*   **Reason for Rejection**: Rejected by author: request cost, and it changes the brief's layout.

#### Alternative U: Store base text for the 3-way merge instead of a frontier

*   **Pros**: The base is readable without Loro.
*   **Cons**: Stores a second copy of every note's text locally. The frontier already lets Loro rebuild the base text with `forkAt`.
*   **Reason for Rejection**: Rejected during drafting (part of the Technical Plan the author approved): it duplicates data the CRDT already holds.

#### Alternative V: Apply a disk edit as `text.update(diskText)` against the current head (today's behaviour)

*   **Pros**: Simple. No fork, no extra peer ID.
*   **Cons**: Deletes remote changes imported after the file was last written. This is today's silent data loss (`vault-reconciler.service.ts:694-712`).
*   **Reason for Rejection**: Rejected during drafting (part of the Technical Plan the author approved): it violates G4. R1 still uses it when the note's frontier equals the stored base frontier, because then there are no remote changes to lose.

## Non-Functional Requirements

*   **Security & Privacy.**
    *   Bucket contents, including the mirror, are plaintext in R1. Anyone with bucket credentials can read the vault and, under D3, add edits through a new device ID. Acceptable only because R1 isn't released to production before R2.
    *   The link QR carries bucket credentials in plaintext. The modal warns: "Anyone who sees this code can read and change your vault."
    *   Device private keys live in `app.saveLocalStorage`, never in the vault folder or `data.json`.
    *   Diagnostics exports replace note text and file names with hashes.
*   **Performance & Latency.**
    *   Edit → bucket ≤ 70 s while typing, about 10 s after the last edit. Remote edit visible ≤ about 130 s (G1, G2).
    *   Fresh device to visible file tree: 1 list + 1 manifest per device + 1 vault snapshot + the vault tail. Target < 10 s for a 2,000-note vault on Wi-Fi.
    *   Opening an unfetched note: 1 snapshot download plus the batches after its covered vector. Each batch downloaded at most once per session (in-memory cache).
    *   Request budget per device per 8-hour day: ≤ 480 writes, about 500 + 480 × (devices) lists, downloads ≤ other devices' writes plus re-downloads for opened notes. Within B2 limits for 2–3 devices.
    *   Signing and verification use Ed25519 (about 1 ms on a phone), once per batch.
*   **Storage growth.** No deletion in R1, so the bucket grows by about 100 batches per device per day (a few KB each) plus snapshots for changed notes at each compaction. Roughly tens of MB per device per 6 months, well under B2's 10 GB free tier.
*   **Rollout & Rollback.** No existing users (decision 12). R1 ships behind no flag; it replaces the old engine. Rollback = install the previous plugin version with a new bucket prefix. R1 writes only under `<vaultId>/`, so old layouts are never touched. Format headers let R2 read R1 data.

--------------------------------------------------------------------------------

### Additional Resources

*   [serverless-sync-concepts-brief.md](serverless-sync-concepts-brief.md): frozen brief; Key Decisions, A1–A5, E2, G′, R, build plan.
*   [serverless-sync-design.md](serverless-sync-design.md): frozen high-level design; request budget, bucket layout, catch-up, history.
*   [2026-12-12_DRIFT_REPORT.md](../../2026-12-12_DRIFT_REPORT.md) and the per-directory `README.md` contracts from the EGM bootstrap.
*   Loro API (`node_modules/loro-crdt/nodejs/loro_wasm.d.ts`, checked during drafting on 1.10.8; the target is 1.21.1): `subscribeLocalUpdates`, `forkAt`, `setNextCommitMessage`, `export({ mode: 'updates-in-range' | 'snapshot' })`, `importBatch`.

### Future Improvements

*   **Snapshot packing.** Pack many small per-doc snapshots into a few large objects to cut per-note requests for `Keep full copy` devices (brief item 9).
*   **Batch tables of contents.** Write a small per-batch index (doc IDs only) next to each batch, so opening an unfetched note downloads only batches that touch it (reduces the D7 cost).
*   **Background pre-fetch** of recently changed notes for offline use.
*   **Plain-folder durable layer** behind `ObjectStore` (Alternative I).

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Work is ordered by milestone. Each milestone ends green on `npm run build`, `npm run lint`, `npm test`, and its exit test. **Nothing in R1 deletes bucket objects.** Paths are relative to the repo root.

### M0 — Foundations

#### 1. `package.json` (Modify)

*   **Type / Scope**: Build configuration.
*   **Proposed Changes**: Upgrade `loro-crdt` from `^1.4.3` (1.10.8 installed today) to `^1.21.1`, the latest release on npm as of 2026-12-16, and regenerate `package-lock.json`. All of R1 is built on this version, so it is the first change in M0: the envelope header records `loroVersion`, the harness pins behaviour, and the Loro WASM cache in CI is keyed by the WASM hash, so it refreshes on its own. Before relying on `subscribeLocalUpdates`, `forkAt`, `setNextCommitMessage`, `export({ mode: 'snapshot' | 'updates-in-range' })` and `importBatch`, check their signatures against the upgraded `loro_wasm.d.ts`. The existing test suite must pass on the new version before any old code is deleted. Add dependencies `@noble/curves` (Ed25519) and `@noble/hashes` (sha256 in Node and WebView without `crypto.subtle` async). Add dev dependency `fast-check` (property tests). Remove `mqtt`, `trystero`, `@trystero-p2p/firebase`, `ws`, `@types/ws` (only used by archived or deleted code). Add script `"lint:core": "eslint src/core --max-warnings 0"` and change `"lint"` to `eslint "src/**/*.ts"`. Add `"test:smoke": "node scripts/core-smoke.mjs"`.

#### 2. `.eslintrc.cjs` (Create)

*   **Type / Scope**: Lint configuration (the repo has none today, so `npm run lint` uses defaults).
*   **Proposed Changes**: `@typescript-eslint` parser and recommended rules. An override for `src/core/**` with `no-restricted-imports` banning `obsidian`, `svelte`, `svelte/*`, `**/adapters/**`, `**/ui/**`, `**/settings`, `**/settings-types`, `**/main`. Ignore `archive/**`.

#### 3. `.github/workflows/ci.yml` (Modify)

*   **Type / Scope**: CI.
*   **Proposed Changes**: Run on pushes and PRs to `main` and `develop-rearch`. Steps after install: `npm run lint`, `npm run build`, `npm test`, `npm run test:smoke`.

#### 4. `jest.config.js` (Modify)

*   **Type / Scope**: Test configuration.
*   **Proposed Changes**: Raise `testTimeout` to 20000 (simulation runs). Add `testPathIgnorePatterns: ['/archive/']`. Keep the `obsidian` mock mapping for adapter tests only.

#### 5. `src/core/ports.ts` (Create)

*   **Type / Scope**: Core interfaces.
*   **Proposed Changes**: The only way core touches the platform.

    ```ts
    interface ObjectStore {
      put(key: string, body: Uint8Array, opts?: { ifNoneMatch?: boolean }): Promise<'created' | 'exists'>;
      get(key: string): Promise<Uint8Array | null>;
      list(prefix: string, opts?: { startAfter?: string; delimiter?: string; max?: number }):
        Promise<{ keys: string[]; prefixes: string[]; truncated: boolean }>;
      head(key: string): Promise<boolean>;
      capabilities(): Promise<{ conditionalPut: boolean }>;
    }
    interface LocalStore { get<T>(store: StoreName, key: string): Promise<T | undefined>;
      put<T>(store: StoreName, key: string, v: T): Promise<void>; delete(store: StoreName, key: string): Promise<void>;
      keys(store: StoreName): Promise<string[]>; }
    type StoreName = 'notes' | 'vault' | 'bases' | 'outbox' | 'fetched' | 'uploaded' | 'cursors' | 'quarantine' | 'logs' | 'blobs';
    interface DiskPort { read(path): Promise<Uint8Array | null>; write(path, bytes): Promise<void>;
      remove(path): Promise<void>; rename(from, to): Promise<void>; list(): Promise<{ path; mtime; size }[]>; }
    interface Clock { now(): number; setTimeout(fn, ms): unknown; clearTimeout(h): void; }
    interface Random { bytes(n: number): Uint8Array; }
    interface Logger { debug/info/warn/error(msg: string, data?: object): void; }
    ```

    No `delete` on `ObjectStore` in R1, so no code path can delete bucket objects.

#### 6. `src/core/testing/in-memory-object-store.ts` (Create)

*   **Type / Scope**: Test double inside core (used by the harness and smoke test).
*   **Proposed Changes**: Map-backed `ObjectStore` with lexicographic `list`, `startAfter`, `delimiter`, `ifNoneMatch`. Fault hooks: `failNext(op, n)`, `delayVisibility(ms)`, `duplicateListResults`, `reorderListResults` (seeded).

#### 7. `src/core/testing/in-memory-local-store.ts` and `src/core/testing/memory-disk.ts` (Create)

*   **Type / Scope**: Test doubles.
*   **Proposed Changes**: Map-backed `LocalStore` and `DiskPort`; `memory-disk` supports `simulateExternalEdit(path, bytes)` and `simulateExternalRename(from, to)` that bypass the watcher.

#### 8. `src/core/format/envelope.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `encodeEnvelope(header, payload, sign) → Uint8Array`, `decodeEnvelope(bytes) → { header, payload, signedBytes, signature }`, `verifyEnvelope(env) → boolean` (checks `deviceId == hash(publicKey)` and the Ed25519 signature). Layout exactly as Technical Plan §7. `FORMAT_VERSION = 1`, `MIN_READER_VERSION = 1`. msgpack via the existing `@msgpack/msgpack`.

#### 9. `src/core/format/keys.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: Key builders and parsers: `updateKey(vaultId, deviceId, seq)`, `snapshotKey`, `manifestKey`, `blobKey`, `mirrorKey`, `vaultJsonKey`, `pad12(n)`, `parseSeq(key)`. Single place for the bucket layout.

#### 10. `src/core/diagnostics/log-buffer.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: Ring buffer of 5,000 entries `{ t, level, msg, data }`. `flush(localStore)` every 30 s to store `logs`. `export(redact)` returns JSON with any `path`, `name` or `text` field replaced by a sha256 prefix.

#### 11. `src/utils/logger.ts` (Modify)

*   **Type / Scope**: Utility.
*   **Proposed Changes**: Implement the core `Logger` port. Every call also appends to the log buffer. Keep console output gated by `enableDebugLogs`.

#### 12. `tests/sim/harness.ts`, `tests/sim/scheduler.ts`, `tests/sim/sim-device.ts` (Create)

*   **Type / Scope**: Simulation harness.
*   **Proposed Changes**: `SimDevice` wraps one `SyncCore` (from M2 onwards; in M0 a stub that writes/reads raw batches) with its own in-memory stores and memory disk. `Scheduler(seed)` interleaves device actions and fault injection. `harness.converge()` runs polls until no device changes for 3 rounds, then asserts identical view hashes and fetched-note hashes.

#### 13. `tests/sim/harness.test.ts` (Create)

*   **Type / Scope**: Test.
*   **Proposed Changes**: M0 exit test: 3 devices, random envelope writes with faults, every device ends with the same set of verified batches.

#### 14. `tests/smoke/core-smoke.ts` and `scripts/core-smoke.mjs` (Create)

*   **Type / Scope**: Node smoke test (no Jest, no `obsidian` mock).
*   **Proposed Changes**: `core-smoke.ts` imports `src/core/index.ts`, creates two cores on one in-memory store, edits a note on one, polls on the other, and asserts equal text. `scripts/core-smoke.mjs` bundles it with the esbuild API (`platform: 'node'`, only `loro-crdt` external, no `obsidian` alias) and runs the bundle with `node`. If any core module imports `obsidian`, bundling fails, because the `obsidian` package ships types only.

#### 15. `tests/core/envelope.test.ts` (Create)

*   **Type / Scope**: Unit test.
*   **Proposed Changes**: Round trip; tampered payload fails; `deviceId` not matching `publicKey` fails; `minReaderVersion` above own version is reported as `unsupported`.

### M1 — Correct merges (no network)

#### 16. `src/core/model/doc-id.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `docIdFor(vaultId, path, registry) → string` implementing `base32(sha256(vaultId ‖ NFC(path) ‖ n))[0..26]` with `n` increasing while the ID belongs to a different non-deleted note. Paths are vault-relative, `/`-separated, NFC.

#### 17. `src/core/model/genesis.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `genesisUpdate(docId, text) → { peer: bigint, bytes }` builds the first insert in a fresh `LoroDoc` with `peer = u64(sha256("genesis" ‖ docId ‖ text))` and `setRecordTimestamp(false)`. `isValidGenesis(docId, peer, ops)` for the verifier.

#### 18. `src/core/model/vault-model.ts` (Create)

*   **Type / Scope**: Core module, replaces `loro-core.ts`.
*   **Proposed Changes**: Owns the vault `LoroDoc` (containers `tree`, `registry` per Technical Plan §2). API: `createFile(path, kind, docId)`, `createFolder(path)`, `move(nodeId, newParentPath, newName)`, `softDelete(docId, noteVV)`, `recordEdit(docId, peer, counter)`, `setBlob(docId, hash, size)`, `export/import`, `subscribeLocalUpdates`. Never deletes tree nodes or registry entries.

#### 19. `src/core/model/note-store.ts` (Create)

*   **Type / Scope**: Core module, replaces `doc-repository.service.ts`.
*   **Proposed Changes**: Loads/saves note `LoroDoc`s from `LocalStore('notes')`, LRU of `maxLruNoteDocs`, debounced save (2 s). Subscribes to each loaded doc's local updates and forwards `{ docId, bytes }` to the outbox and `recordEdit` to the vault model. `drop(docId)` for `Free up space`. Sets each doc's peer ID to the device main peer.

#### 20. `src/core/view/tree-view.ts` (Create)

*   **Type / Scope**: Core module, replaces `tree-index.service.ts` and all conflict code.
*   **Proposed Changes**: `computeView(vault, fetched: Set<docId>, prev?) → { entries, notices }` exactly as Technical Plan §3. Pure: takes a read-only vault snapshot; a unit test asserts the vault doc's version vector is unchanged after the call.

#### 21. `src/core/bridge/placeholders.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `notePlaceholder(docId) → Uint8Array` (exact text from Technical Plan §4), `attachmentPlaceholder() → Uint8Array(0)`, `placeholderHash(docId, kind)`.

#### 22. `src/core/bridge/rename-detector.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `detect(disappeared: Base[], appeared: { path, hash }[]) → { renames, deletes, creates }` — rename only for a unique exact hash match (A5).

#### 23. `src/core/bridge/disk-bridge.ts` (Create)

*   **Type / Scope**: Core module, replaces `vault-reconciler.service.ts`.
*   **Proposed Changes**: `applyView(diff)` (CRDT → disk, with ignore-set registration through a callback), `onDiskChange(path)`, `onDiskBatch(events)`, `startupScan()`. 3-way merge with `forkAt(base.frontier)` and a fresh bridge peer from `Random`; records bridge peers in `LocalStore('cursors', 'declaredPeers')` for the next batch header. Commit message `"external edit"` when `isEditorOpen(path)` (callback) is false. Placeholder handling per §4, including "fetch then merge" when a placeholder is edited (calls content fetcher; queues the merge if offline and keeps the edited file untouched until fetch succeeds).

#### 24. `src/adapters/obsidian/obsidian-filesystem.ts` (Modify)

*   **Type / Scope**: Adapter.
*   **Proposed Changes**: Implement `DiskPort` using `app.vault.adapter` (read/write binary, `list` via recursive `adapter.list`, `stat`). Keep `vault.process` for markdown writes of open files so the editor isn't reset.

#### 25. `src/adapters/obsidian/obsidian-vault-watcher.ts` (Modify)

*   **Type / Scope**: Adapter.
*   **Proposed Changes**: Emit events to `DiskBridge.onDiskBatch` (debounced 300 ms) instead of the reconciler. Keep the ignore-set. Add `isEditorOpen(path)` from `workspace.getLeavesOfType('markdown')`.

#### 26. `src/core/reconciler/vault-filter.ts` (Move → `src/core/bridge/vault-filter.ts`)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: Unchanged logic; also excludes the diagnostics export file pattern `p2p-diagnostics-*.json`.

#### 27. Tests for M1 (Create)

*   **Type / Scope**: Unit and property tests.
*   **Proposed Changes**:
    *   `tests/core/doc-id.test.ts`: same path and registry → same ID; renamed-away path gets `n = 1` for a new note.
    *   `tests/core/genesis.test.ts`: identical content dedupes; different content gives the same order on both orders of import.
    *   `tests/core/tree-view.test.ts`: A3 restore, A4 suffixes (including case and NFC variants), A2 collapse, purity.
    *   `tests/core/disk-bridge.test.ts`: external edit after remote import keeps both (the bug at `vault-reconciler.service.ts:694-712`); rename detection cases from the A5 table; placeholder never uploaded; edited placeholder merges after fetch.
    *   `tests/sim/merge-properties.test.ts`: fast-check over random creates, edits, renames, deletes and external edits across 3 devices exchanging raw updates directly (no bucket yet) → identical views, no `(Conflict` paths, no lost inserted text. Includes the daily-note template case (CUJ 3).

### M2 — Bucket sync for one person's devices

#### 28. `src/core/identity/device-identity.ts` (Create)

*   **Type / Scope**: Core module, replaces `loro-identity-manager.ts`.
*   **Proposed Changes**: `loadOrCreate(secureStore)` returns `{ deviceId, publicKey, sign(bytes), mainPeer }`. `secureStore` is a port implemented by the adapter with `app.saveLocalStorage`. Main peer from `Random`. `rotate()` for clone detection.

#### 29. `src/adapters/obsidian/local-secure-store.ts` (Create)

*   **Type / Scope**: Adapter.
*   **Proposed Changes**: `get/set` via `app.loadLocalStorage` / `app.saveLocalStorage`, keys `p2p-device-key-<vaultId>` and `p2p-main-peer-<vaultId>`.

#### 30. `src/core/durable/outbox.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `append({ docId, bytes })` (awaits IndexedDB write), `peekAll()`, `remove(ids)`, `count()`, `oldestAt()`.

#### 31. `src/core/durable/uploader.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: Cadence timers (10 s idle, 60 s max, on background). Builds one batch envelope: `parts` grouped by docId (multiple outbox entries for one doc are concatenated with `importBatch` semantics on read; written as separate parts), `peers` = main + declared bridge + genesis peers used. Uploads referenced blobs first (`blobs/<hash>`, create-only, skip if `head` true). Computes next seq (§7), `put(..., { ifNoneMatch: true })`, on `exists` relists and retries. Records the seq in `LocalStore('uploaded')`; removes outbox entries; updates backup status.

#### 32. `src/core/durable/verifier.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `verifyBatch(env, peerClaims) → ok | quarantine(reason)`: signature, `deviceId` match, format version, every op peer in `peers`, non-genesis peers not claimed by another device (claims persisted in `LocalStore('cursors', 'peerClaims')`, first claim by `(deviceId, seq)` key order wins), genesis peers validated with `isValidGenesis`. Quarantine stored in `LocalStore('quarantine')` and re-checked each poll.

#### 33. `src/core/durable/poller.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: 60 s timer in foreground, plus `pollNow()` on launch/resume. Discovers device prefixes, lists each with `startAfter` cursor (`LocalStore('cursors')`), downloads, verifies, imports vault-doc parts and parts for fetched docs (D7), drops the rest, keeps downloaded batches in an LRU (`src/utils/lru-cache.ts`, 200 entries). Clone check against `LocalStore('uploaded')`. Emits `remoteChanged` so the core recomputes the view.

#### 34. `src/core/diagnostics/backup-status.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: Observable `{ lastConfirmedUploadAt, pending, oldestPendingAt, lastPollAt, lastError, readOnlyReason? }`, consumed by the status bar and the Sync tab.

#### 35. `src/core/sync-core.ts` and `src/core/index.ts` (Create)

*   **Type / Scope**: Core composition root.
*   **Proposed Changes**: `createSyncCore({ ports, vaultId, settings }) → SyncCore` wiring model, view, bridge, outbox, uploader, poller, fetcher, compactor, diagnostics. Public API: `start()`, `stop()`, `onAppBackground()`, `onAppForeground()`, `fetch(path)`, `freeUpSpace(paths)`, `setKeepFullCopy(bool)`, `checkBucket()`, `exportDiagnostics()`, `history(path)`, `revert(path, frontier)`, `status$`, `notices$`, `queue$`, `quarantine$`. `index.ts` re-exports only these and the port types.

#### 36. `src/adapters/storage/s3-object-store.ts` (Create)

*   **Type / Scope**: Adapter, replaces `s3-sync.service.ts`.
*   **Proposed Changes**: `ObjectStore` over `@aws-sdk/client-s3` (`PutObject` with `IfNoneMatch: '*'`, `GetObject`, `ListObjectsV2` with `StartAfter`/`Delimiter`, `HeadObject`) using `ObsidianHttpHandler` (`requestUrl`, avoids WebView CORS). `capabilities()` probes conditional put once by writing `<vaultId>/.probe/<random>` twice. Maps HTTP errors to typed errors for notices. Also `checkBucket()` helpers: `GetBucketVersioning`, `GetBucketLifecycleConfiguration` (unknown on failure).

#### 37. `src/adapters/storage/indexed-db.provider.ts` (Modify)

*   **Type / Scope**: Adapter.
*   **Proposed Changes**: Implement `LocalStore`. New DB name `p2p-sync-<vaultId>` (new random vault ID, so no collision with the old DB), version 1, stores = `StoreName` values. Old DB is ignored (clean break).

#### 38. `src/adapters/obsidian/status-bar.ts` (Create)

*   **Type / Scope**: Adapter UI.
*   **Proposed Changes**: Renders `status$`: "Backed up 40 s ago", "3 changes not backed up", "Read-only: update the plugin", "Downloading 12 files". Click opens the Sync tab.

#### 39. `src/adapters/obsidian/commands.ts` (Create)

*   **Type / Scope**: Adapter.
*   **Proposed Changes**: Commands: `Check bucket`, `Export diagnostics`, `Sync now`, `Show link QR`, `Free up space for current file/folder` (also in the file-menu context), `Fetch current file`.

#### 40. `src/adapters/obsidian/open-hooks.ts` (Create)

*   **Type / Scope**: Adapter.
*   **Proposed Changes**: `workspace.on('file-open')`: if the file is a placeholder, call `core.fetch(path)`. After a note is fetched or opened, read `metadataCache.getFileCache(file).embeds` and fetch unfetched embedded attachments. `app.workspace` visibility/`document.visibilitychange` → `core.onAppBackground/Foreground`.

#### 41. `src/settings-types.ts` (Modify)

*   **Type / Scope**: Settings model.
*   **Proposed Changes**: New `P2PSettings`: `settingsVersion: 1`, `vaultId`, `deviceName`, `userColor`, `enableDebugLogs`, `debugLevel`, `maxSyncFileSize`, `maxLruNoteDocs`, `keepFullCopy: false`, `s3Endpoint`, `s3Region`, `s3BucketName`, `s3AccessKeyId`, `s3SecretAccessKey`. Remove all MQTT, WebRTC, LAN, mailbox fields, `secretKey`, `enableS3Sync`, `snapshotIntervalMinutes`, `enableHumanReadableSnapshots`, `enableAggressiveReplication`, `syncDeltaFrequency`, `trashRetentionDays`, `ENABLE_QR_FUNCTIONALITY`, `LocalNetworkMode`.

#### 42. `src/settings.ts` (Modify)

*   **Type / Scope**: Settings UI (961 lines today).
*   **Proposed Changes**: Rewrite to three sections: **Bucket** (fields, "Check bucket" button, "Create vault in this bucket" for the first device), **This device** (device name, colour, `Keep full copy` toggle with a note on download size, device ID shown read-only), **Diagnostics** (debug logs, export). Remove network status rendering and all transport sections.

#### 43. `src/ui/qr-modals.ts` (Rename → `src/ui/link-modals.ts`, Modify)

*   **Type / Scope**: UI.
*   **Proposed Changes**: `ShowLinkQrModal`: payload `{ v: 1, vaultId, s3Endpoint, s3Region, s3BucketName, s3AccessKeyId, s3SecretAccessKey }` as QR (msgpack + base64url), with the plaintext warning. `ScanLinkQrModal`: scans with `html5-qrcode`, writes settings, runs catch-up. Remove the `secretKey` payload and `ENABLE_QR_FUNCTIONALITY` gate.

#### 44. `src/bootstrapper.ts` (Modify)

*   **Type / Scope**: Composition (adapter side).
*   **Proposed Changes**: Replace phases 0–4 with: build ports (IndexedDB `LocalStore`, S3 `ObjectStore`, `DiskPort`, secure store, clock, random, logger) → `createSyncCore` → wire watcher, open hooks, status bar, commands, sidebar → `core.start()`. No Trystero, no leader election, no network manager.

#### 45. `src/main.ts` (Modify)

*   **Type / Scope**: Plugin entry.
*   **Proposed Changes**: Remove `generateVaultId()` (vault ID now comes from settings, created by "Create vault" or the link QR), cursor extension registration, QR feature flag, "Master Reset" and "Wipe" commands. `onunload` → `core.onAppBackground()` then `core.stop()`. Remove the 3 s history polling loop; history refreshes on `notices$`/`remoteChanged`.

#### 46. Tests for M2 (Create)

*   **Type / Scope**: Unit, adapter and simulation tests.
*   **Proposed Changes**:
    *   `tests/core/uploader.test.ts`: cadence; seq from listing after cleared local state; `exists` → relist and retry; outbox entries removed only after success.
    *   `tests/core/verifier.test.ts`: tampered batch, foreign peer claim, valid genesis peer, unknown `minReaderVersion`.
    *   `tests/core/poller.test.ts`: `startAfter` cursors; parts for unfetched docs dropped; clone detection.
    *   `tests/adapters/s3-object-store.test.ts`: request shapes against a mocked `ObsidianHttpHandler`.
    *   `tests/sim/bucket-sync.test.ts`: 3 devices on the in-memory store with faults and crashes between outbox and upload → convergence, nothing lost (CUJ 5).

### M3 — Snapshots, catch-up, content on demand, mirror

#### 47. `src/core/durable/manifest.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `buildManifest(docs)`, `mergeManifests(list) → Map<docId, Entry[]>` (dominating entry, or all concurrent ones), per Technical Plan §8.

#### 48. `src/core/durable/catch-up.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: Fresh-device path: list manifest prefixes → merged manifest → vault snapshot(s) → vault tail → write placeholders via the bridge. Also used on launch when local state is missing.

#### 49. `src/core/content/content-fetcher.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `fetch(docId)` (snapshot + tail per §6, single-flight per doc), `fetchBlob(hash)`, full-copy queue (concurrency 2, foreground only, progress on `queue$`), `freeUpSpace(docIds)` with the backed-up check (outbox has no entries for the doc and `LocalStore('uploaded')` covers its local frontier). Maintains `LocalStore('fetched')`.

#### 50. `src/core/durable/compactor.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: Trigger rules from §8 (`isWifiOrDesktop` passed in as a port). For each held-current doc changed since its newest manifest entry: export snapshot, put create-only, then write the manifest last. Never deletes. Skips when read-only.

#### 51. `src/core/durable/mirror-writer.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: After a successful manifest write, `put mirror/<diskPath>` for compacted notes whose text changed (plain put, overwrites allowed for `mirror/` only), then `mirror/_index.json` = list of live mirror paths. Skips placeholders.

#### 52. `src/core/history/history.service.ts` (Move from `src/core/engine/history.service.ts`, Modify)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: Depend on `NoteStore` and `VaultModel` instead of `LoroCore`/`PresenceService`. Peer names: device ID short form (authors arrive in M5). Surface commit messages (`"external edit"`). `revert(docId, frontier)` = `text.update(textAt(frontier))` as a new commit. Unfetched notes: fetch first.

#### 53. `src/core/history/history-collator.ts` and `src/core/history/history-utils.ts` (Move from `src/core/engine/history-collator.ts` and `src/utils/history-utils.ts`)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: Import `HistoryItem` from new `src/core/history/history-types.ts` (Create) instead of `ui/loroStore` (removes the svelte dependency from core).

#### 54. `src/ui/loroStore.ts` (Modify)

*   **Type / Scope**: UI store.
*   **Proposed Changes**: Remove network/peer state; keep `docStore`; re-export `HistoryItem` from core. Add `syncStatus`, `downloadQueue`, `quarantine` stores fed from core observables.

#### 55. Sidebar (decision: History + rewritten Sync tab, Rooms removed)

*   `src/ui/views/SidebarView.ts` (Modify): two tabs, History and Sync.
*   `src/ui/components/SidebarTabs.svelte` (Modify): remove the Rooms tab.
*   `src/ui/components/SidebarContent.svelte` (Modify): route to History or Sync only.
*   `src/ui/components/views/SyncView.svelte` (Modify): render `BackupStatus`, `DownloadQueue`, `QuarantineList`.
*   `src/ui/components/sync/BackupStatus.svelte` (Create): last backup, pending count, last poll, last error, read-only reason, `Sync now` and `Check bucket` buttons.
*   `src/ui/components/sync/DownloadQueue.svelte` (Create): `Keep full copy` progress, files currently fetching, failures with retry.
*   `src/ui/components/sync/QuarantineList.svelte` (Create): quarantined batches with device ID, reason, first seen.
*   `src/ui/components/SyncHealth.svelte` (Delete): P2P/network health only.
*   `src/ui/components/sidebar/RoomsTab.svelte`, `src/ui/components/views/RoomsView.svelte` (Delete): no peers in R1.
*   `src/ui/components/sidebar/SyncTab.svelte`, `HistoryTab.svelte` (Keep): thin wrappers.
*   `src/ui/components/views/HistoryView.svelte`, `HistoryViewAvatar.svelte`, `HistoryViewTwoLine.svelte`, `DiffView.svelte` (Modify): call `core.history`/`core.revert`; show "external edit" tag.
*   `src/ui/components/HistoryViewOld.svelte` (Delete): unused.
*   `src/ui/views/HistoryDiffView.ts` (Modify): restore via `core.revert` instead of `plugin.loroService.setText`.

#### 56. Tests for M3 (Create)

*   **Type / Scope**: Unit and simulation tests.
*   **Proposed Changes**:
    *   `tests/core/manifest.test.ts`: merge picks dominating entries; concurrent entries both kept.
    *   `tests/core/content-fetcher.test.ts`: fetch = snapshot + tail; `Free up space` refuses when outbox non-empty; placeholder written after.
    *   `tests/core/compactor.test.ts`: manifest written last; crash between snapshot and manifest leaves readers on the old manifest; no `delete` reachable (compile-time: `ObjectStore` has none).
    *   `tests/core/mirror-writer.test.ts`: mirror matches view paths; placeholders never mirrored.
    *   `tests/sim/catch-up.test.ts`: fresh 4th device sees the full tree with placeholders; opening any note gives the same text as the other devices (CUJ 2, CUJ 6).
    *   `tests/history-collator.test.ts` (Modify → `tests/core/history-collator.test.ts`): new import paths.

### Removals (land with M2, when the new path replaces the old)

| File | Action | Rationale |
|---|---|---|
| `src/core/engine/conflict-resolver.ts` | Delete | Writes conflict renames/deletes into the CRDT; replaced by the pure view (A1). |
| `src/core/engine/leader-election.service.ts` | Delete | No leader in R1 (decision 4). |
| `src/core/engine/sync-orchestrator.ts` | Delete | Old peer protocol (`n-push`, `n-reset` discarding history). R3 designs a transport-independent session. |
| `src/core/engine/loro.service.ts`, `loro-core.ts`, `doc-repository.service.ts`, `tree-index.service.ts`, `system-state-tracker.ts`, `note-reconciliation-types.ts`, `loro-identity-manager.ts`, `config-sharing.service.ts` | Delete | Replaced by `vault-model`, `note-store`, `tree-view`, `sync-core`, `device-identity`; config sharing used `secretKey` over Trystero. |
| `src/core/reconciler/vault-reconciler.service.ts`, `reconciliation-state.ts` | Delete | Replaced by `disk-bridge` and the `bases` store. |
| `src/core/interfaces/index.ts`, `storage.ts`, `mailbox-backend.interface.ts` | Delete | Replaced by `src/core/ports.ts`; `index.ts` imported `obsidian`. |
| `src/adapters/storage/s3-sync.service.ts`, `s3-fallback.service.ts` | Delete | Leader snapshot overwrite; replaced by `s3-object-store` + durable layer. |
| `src/adapters/network/mailbox-sync-orchestrator.ts`, `firebase-sync.service.ts`, `upstash-redis-sync.service.ts`, `redis-transport.ts` | Delete | Mailbox backends removed (decision 4). |
| `src/adapters/obsidian/loro-syncable-document.ts` | Delete | Replaced by `note-store` + `vault-model`. |
| `src/security.ts` | Delete | `secretKey` and fake-salt PBKDF2 removed. |
| `src/utils/greedy-batcher.ts`, `src/utils/node-metadata.ts`, `src/utils/obsidian-fetch.ts` | Delete | Only used by deleted code, or unused. |
| `src/dev-config.ts` | Delete | Tunables for the old reconciliation protocol only. |
| `src/adapters/network/trystero-adapter.ts`, `trystero-local-strategy.ts`, `local-server.service.ts`, `local-network-host-election.service.ts`, `lan-discovery.service.ts`, `webrtc.service.ts`, `mqtt.service.ts` | Move → `archive/live-layer/` | R3 reference (§13). |
| `src/core/engine/network-manager.service.ts`, `file-transfer.service.ts`, `chunk-engine.service.ts`, `asset-prober.service.ts`, `presence.service.ts`, `src/core/interfaces/network.ts`, `src/core/interfaces/p2p-types.ts` | Move → `archive/live-layer/` | R3 reference; brief §B keeps the transfer code for no-bucket attachments. |
| `src/mqtt-patched.ts`, `src/cursor-extension.ts`, `src/ui/components/RoomView.svelte`, `src/ui/components/NetworkStatus.svelte` | Move → `archive/live-layer/` | Live-layer UI and MQTT patch; R3. |
| `tests/trystero-adapter.test.ts`, `webrtc.service.test.ts`, `mqtt.service.test.ts`, `local-server.service.test.ts`, `network-manager.test.ts` | Move → `archive/live-layer/tests/` | Tests of archived modules. |
| `tests/bidirectional-sync`, `binary-sync-repro`, `bootstrapper`, `conflict-resolution-loop`, `ghost-buffer`, `greedy-batcher`, `handle-remote-delete-race`, `healing-loop`, `leader-election.service`, `loro-document-hardening`, `loro-persistence`, `loro-tree-sync`, `mapping-storage`, `metadata-storage`, `multiplex-convergence`, `network-fault-tolerance`, `network-integration`, `note-blob-metadata`, `note-pulse`, `note-smoothness`, `repro-deletion-bug`, `repro-regression`, `s3-sync`, `slice2-integration`, `slice3-integration`, `sync-lifecycle-integration`, `sync-orchestrator-multiplex`, `trash-lifecycle`, `two-phase-sync`, `vault-reconciler` (`.test.ts`) and `tests/__helpers__/create-loro-service.ts` | Delete | Test deleted code or the old protocol. Their scenarios (delete races, trash, binary sync, bidirectional edits) are re-covered by the M1–M3 property and simulation tests. |
| `tests/env.test.ts`, `tests/__mocks__/obsidian.ts` | Keep / Modify | Mock gains `loadLocalStorage`/`saveLocalStorage`, `metadataCache.getFileCache`. |

### Documentation

| File | Action | Rationale |
|---|---|---|
| `docs/designs/serverless-sync-r1.md` | Create | This design. |
| `docs/designs/serverless-sync-design.md` | Modify | Add a line under the status banner linking to the R1 design. |
| `README.md` | Modify | Replace setup instructions (secret key, MQTT, LAN) with bucket setup, link QR, `Keep full copy`, `Free up space`, and the R1 limits (no live sync, plaintext bucket). |
| `src/README.md`, `src/core/README.md`, `src/core/engine/README.md`, `src/core/interfaces/README.md`, `src/core/reconciler/README.md`, `src/adapters/README.md`, `src/adapters/network/README.md`, `src/adapters/storage/README.md`, `src/adapters/obsidian/README.md`, `src/ui/README.md`, `src/ui/components/README.md`, `src/ui/components/sidebar/README.md`, `src/ui/components/views/README.md`, `src/ui/views/README.md`, `src/ui/utils/README.md`, `src/utils/README.md` | Modify / Delete | Update each directory contract to the new modules; delete the READMEs for `src/core/engine`, `src/core/interfaces`, `src/core/reconciler` and `src/adapters/network` once those directories are empty, and create `src/core/{format,identity,model,view,bridge,durable,content,diagnostics,history,testing}/README.md` with one-paragraph contracts. |
| `archive/live-layer/README.md` | Create | What is archived, why, and that it doesn't build. |
| `CHANGELOG.md` | Modify | R1 entry: breaking change, new setup. |
| `manifest.json`, `versions.json`, `package.json` version | Modify | Bump to `0.2.0` (breaking, clean break). |

### Verification Plan

*   **Compilation/Build**: `npm run build` (`tsc -noEmit` + esbuild production).
*   **Static Analysis & Linting**: `npm run lint` with the new `.eslintrc.cjs`; the `src/core/**` import ban must report zero violations.
*   **Unit Tests**: `npm test` — all `tests/core/**`, `tests/adapters/**`.
*   **Simulation / Property Tests**: `tests/sim/**` with at least 200 fast-check runs per property in CI and a fixed seed list for regressions. Exit checks per milestone as stated above.
*   **Node smoke test**: `npm run test:smoke`.
*   **Test Coverage Requirement**: ≥ 85% line coverage for `src/core/**` (`jest --coverage --collectCoverageFrom='src/core/**'`), excluding `src/core/testing/**`.
*   **Manual E2E (R1 exit, from the brief's M2/M3 rows)**: real desktop + iPhone on B2:
    1.  CUJ 1–2: set up, link by QR, tree visible on the phone with placeholders.
    2.  Edits both ways arrive within about 2 minutes.
    3.  Kill the phone mid-edit; the edit arrives after relaunch (CUJ 5).
    4.  Same daily note created offline on both (CUJ 3).
    5.  Agent appends with Obsidian closed (CUJ 4).
    6.  Delete vs edit (CUJ 7).
    7.  `Free up space` on a folder, then reopen a file.
    8.  `mirror/` in the B2 web console matches the vault after compaction.
    9.  `Export diagnostics` on the phone produces a file with no note text.

--------------------------------------------------------------------------------

*Drafted with EGM*
