# Free, Serverless Sync for Obsidian: Concepts Brief

* **Author:** skg9021
* **Date:** 2026-12-13 (frozen 2026-12-15)
* **Status:** Frozen
* **R2 updates:** [serverless-sync-r2.md](serverless-sync-r2.md) supersedes Key Decisions 7 (bucket encryption moved into R2, D16), 10 (`mirror/` removed, D17), 11 and frozen decision G′ (owner-only compaction instead of countersigning, D21–D22), and frozen decision R step 2 (single shared bucket credential + cryptographic epoch rotation instead of B2's key API, D14/D16).
* **Source design:** [serverless-sync-design.md](serverless-sync-design.md)
* **Reviewed by:** 7 independent reviewers, each in a fresh context with no knowledge of this conversation: design, codebase/observability, zoom-out, comprehension, implementation readiness, structural, and inventive catalyst.

## Overview

The redesign replaces the plugin's current sync with a design that costs \$0 and needs no server. It targets one person using the same vault on desktop and phone, and optionally a small group of trusted collaborators and AI agents editing the files directly.

- **Merging:** every merge is done by Loro (a CRDT library) on each device. No conflict files are ever created.
- **Two sync layers carry the same Loro update bytes:**
  - a **live layer** for changes within seconds: WebRTC, with free public Nostr relays for signaling and the existing local server for LAN;
  - a **durable layer** for backup and catch-up within about a minute: an optional S3-compatible bucket the user owns (e.g. Backblaze B2 free tier), where each device only adds files under its own prefix, plus snapshots and compaction.
- **History:** each file keeps its own history, and a revert is a new forward change.
- **Access:** the shared `secretKey` is replaced by per-device keys, a member list signed by owners, single-use invites, and revocation that issues a new key. Bucket encryption comes later.

## Analysis

The reviewers agreed on the core: Loro on every device, both layers carrying identical bytes so no mode switch is needed, and the bucket as passive storage that is only ever added to. The weak spots are the parts the doc **doesn't specify yet** and the parts that **delete data**.

### Blockers

**1. The merge rules, the actual fix for G2, aren't written down.** *(zoom-out, comprehension, structural, inventive catalyst)*
- The doc says "unchanged from v1", but v1 isn't in the document. The behaviour users see is never defined for these cases:
  - **Same-path creates.** Example: phone and laptop both create today's daily note offline from the same template. With two separate docs, a merge gives one note containing the template twice.
  - **Delete vs edit, and rename vs rename.**
  - **Renames done outside Obsidian.** An agent running `mv A.md B.md` while Obsidian is closed looks like "delete A + create B". If someone edited A remotely in the meantime, "edit beats delete" brings A back, so you end up with two copies.
- **Today's resolver writes its fixes into the shared data** ([conflict-resolver.ts:137-158](../../src/core/engine/conflict-resolver.ts#L137-L158)). Every device "repairs" the shared state and those repairs sync back to everyone else, which loops. That is probably why a "Master Reset" command exists.
- The 3-way disk bridge also needs saved per-file state (the "base" text or frontier at the last disk write). It isn't in the data model.
- **Recommendation:** put a "Merge rules" section first in the design.
  - Tree resolution is a **pure, deterministic function of the CRDT state**, computed when the tree is shown or written to disk, and never written back into the CRDT.
  - New files get a doc ID derived from (vault, path), and identical starting content is kept only once.
  - Renames are detected by comparing content with the stored base.
  - Specify where the base is stored and when it is reset.
  - Property tests apply concurrent operations in random order and check that every device ends up identical.

**2. "Bucket optional" contradicts G1 and the offline half of G2.** *(zoom-out, comprehension, inventive catalyst)*
- Without a bucket, nothing keeps data while the other device is off. You get no backup and no syncing while the desktop sleeps. This is a hard limit, not a fixable trade-off.
- The no-bucket mode also keeps P2P binary transfer ("otherwise over the live layer"), which the doc says elsewhere it removes.
- **Recommendation:**
  - Restate the goals as "**G1 and async sync need a bucket**".
  - Present no-bucket mode as "live/LAN only, best effort, text only".
  - Send attachments only through the bucket, and delete P2P chunk transfer.
  - Make the bucket the default during setup.

**3. There's no migration path, and the bucket format has no versioning.** *(implementation readiness, structural, comprehension)*

> [!NOTE]
> **Author response:** there are no existing users or active devices, so the migration half doesn't apply. This becomes a clean break (see open question C). Format versioning still applies.

- Today the bucket prefix and the Loro peer ID storage keys come from `hash(secretKey)` ([s3-sync.service.ts:73-74](../../src/adapters/storage/s3-sync.service.ts#L73-L74), `loro-identity-manager.ts:21-45`). Switching to a random vault ID strands existing data.
- During rollout, old and new devices would share no room and no bucket prefix, yet each would show "synced".
- Removing the mailbox can drop changes still queued in it.
- Old clients keep creating `(Conflict - …)` files.
- Several plugin versions will write to the same bucket with no coordinator, so any later format change becomes a breaking change.
- **Recommendation:**
  - A one-time **"Upgrade vault"** step:
    1. Pull everything in (old snapshot, drain the mailbox, sync with every peer).
    2. Keep the existing peer IDs.
    3. Write the new layout.
    4. Leave a `MIGRATED.json` marker.
    5. Rotate the bucket key so old clients fail loudly.
  - Give every object and handshake a header from day one: `formatVersion`, `minReaderVersion`, plugin and Loro versions, encryption flag, and exact signed bytes.
  - A client that sees a newer format **reads only. It never compacts or deletes.**
  - Add `settingsVersion` migrations, and a tool that folds legacy conflict files back into their notes.

**4. Compaction and deletion can lose data.** *(design, structural, zoom-out, codebase, inventive catalyst)*
- Manifests written at the same time by different devices can't be ranked ("newest" isn't defined).
- Garbage collection can delete a snapshot that another device has uploaded but not yet listed in its manifest.
- Any member's manifest, even one from a buggy or outdated device, can trigger deletion six months later.
- Everyone holds a key that can delete, and the lifecycle rule then purges hidden versions for good.
- **Recommendation:**
  - Readers merge all manifests that aren't strictly older, picking the newer snapshot for each doc.
  - Never delete anything younger than about 24 h. Write the manifest last.
  - **Keep deleting separate from compacting:** any device may compact, but only owner devices delete, and only after re-checking.
  - Editors get bucket keys **without delete rights**. Hidden-version lifecycle is at least 30 days. Keep a signed log of every garbage-collection run.
  - The simpler alternative from zoom-out: each device deletes only files under its own prefix.

**5. The latency targets are missed by the doc's own numbers.** *(design, inventive catalyst)*
- Up to 60 s before a device writes, plus up to 60 s before the other device polls, is about 120 s. That's over the one-minute target.
- When the direct connection fails (common on mobile carriers), collaboration drops from seconds to 1–2 minutes.
- **Recommendation:** a **Nostr "doorbell"**. After each bucket write, publish a tiny signed event saying "device X wrote file N". It contains no note text and uses an event type relays forward but don't store. Peers then fetch that one file straight away.
  - While collaborators are online but not directly connected, shorten the write delay to 1–2 s.
  - Keep the 60 s poll only as a backstop.
  - Result: about 2–5 s through the bucket, with no TURN server.

**6. Each device would re-upload everyone else's changes.** *(design)*
- Exporting "everything since I last sent" also includes changes received from other devices over the live layer. Writes, storage and downloads then grow with the number of devices squared.
- **Recommendation:** a device writes **only its own changes** to the bucket. Add an "orphan rescue" rule: if another device's live changes don't appear in that device's bucket folder after T minutes, a receiver uploads them, tagged with the original author.

**7. Failures are silent, and phones have no diagnostics.** *(codebase/observability, comprehension)*
- Logs only go to the console ([logger.ts:31-44](../../src/utils/logger.ts#L31-L44)), which nobody can see on a phone.
- A failed bucket upload is only logged.
- Updates from unknown or removed devices "are ignored" without trace. That includes legitimate members whose member-list entry hasn't arrived yet.
- **Recommendation:**
  - Show **"Backed up 40 s ago / 3 changes not backed up"** in the status bar, with a persistent warning past a threshold.
  - **Quarantine** rejected files and re-check them whenever the member list changes.
  - Keep a local log buffer and an "Export diagnostics" command (note text removed).
  - Compare content hashes between peers to detect silent divergence.
  - Show connection state per peer, with the failure reason.

### Major

**8. Identity in phase 1: the reviewers disagree on size, and there are specific gaps.**
- **Too big** *(zoom-out)*: among trusted people, epoch keys protect nothing until encryption exists. Reading the WebRTC (DTLS) fingerprint means reaching underneath Trystero. Suggested phase 1: a random high-entropy secret shared by QR, a real salt, and a `personName` per device. Move the rest to phase 2.
- **Too small** *(design, inventive catalyst)*: removing `secretKey` also removes Trystero's `password` option ([trystero-adapter.ts:76](../../src/adapters/network/trystero-adapter.ts#L76)). With a public vault ID, strangers could find the room, collect members' IP addresses and repeatedly try to connect to phones. So **encrypting signaling and wire messages** should move *into* phase 1.
- **Gaps, whichever way you go:**
  - Signed files don't prove who wrote an edit. Loro peer IDs aren't authenticated, so bind each peer ID to a device key inside the member list.
  - Someone with bucket credentials can delete member-list entries and roll the list back. Fix with hash-chaining, and each device refusing to move backwards.
  - "Later edits are rejected" needs a **cutoff** recorded in each `remove` entry.
  - "Removal beats add" means a removed device could never be re-added. Give each entry a unique nonce.
  - **Joining requires the owner to be online.** An invitee can't leave a request in the bucket before it has credentials. Fix: the invite carries a write-only `join-requests/` permission.
  - Revoking with a shared bucket key locks out members who are offline. Fix: one bucket key per person.
  - The current peer ID lives in localStorage shared by every vault on the device. A copied vault could reuse it, which corrupts the CRDT. Fix: store it with `app.saveLocalStorage`, generate it with `crypto.getRandomValues`, and detect clones. Note that `resetIdentity` clears the wrong keys today.

**9. Request and storage costs grow with team size.** *(design, structural)*
- Listing one prefix per device means N list requests per poll per device. Cloudflare R2 counts listing as a write-class (Class A) operation, so ten devices exceed R2's free tier.
- A fresh device makes one request per note.
- B2 limits free downloads to about 3× the stored data.
- History and old attachment versions are never trimmed.
- **Recommendation:**
  - Use one time-ordered update log (or rely on the doorbell).
  - Mark retired devices in the manifest.
  - Pack snapshots into a few large files.
  - Track and show usage, with a warning at 70–80% of quota.
  - Give a storage model that includes blobs and snapshots.

**10. Mobile realities.** *(design, implementation readiness, inventive catalyst)*
- iOS may suspend or kill the app before the final upload, and can clear localStorage.
- **Recommendations:**
  - A **local outbox**: save each change to IndexedDB at once, and delete it only after the upload is confirmed.
  - Work out the next file number by listing the bucket, not from a local counter. Otherwise a cleared counter makes the device overwrite its own earlier files.
  - Use create-only uploads (`If-None-Match`) where the provider supports them.
  - Phones can't load the whole vault to compact, so compact per doc.
  - Limit the number of simultaneous live connections on mobile.
  - Check that S3 calls avoid CORS problems in mobile WebViews (`requestUrl`).

**11. Scope of the first draft.** *(zoom-out, implementation readiness)*
- Async collaboration and the one-minute target are met by the bucket alone. The live internet layer could be a **second slice**, which costs nothing extra later because both layers carry the same bytes.
- Ship the data-loss fixes first: merge rules, disk bridge, and a bucket that is only ever added to.
- Build a deterministic multi-device simulation with injected faults **before** any deletion code ships.

**12. Boundaries and enforcement.** *(structural)*
- One transport-independent sync session, with each transport reduced to a pipe.
- A narrow `ObjectStore` interface (put/get/list/delete) with an in-memory version for tests.
- Enforce "core has no Obsidian imports" with a lint rule and a Node smoke test in CI.
- Specify the member list as its own hash-linked structure with its own tests.

**13. Agents.** *(comprehension)*
- The "~0 effort" estimate covers edits picked up while Obsidian runs. The main agent case is edits made while Obsidian is **closed**, which are picked up by the bridge at the next launch.
- Decide whether agents get their own identity for attribution, or are deliberately shown under the host device.

### Where the reviewers disagree (needs your call)

| Topic | Position A | Position B |
|---|---|---|
| Identity in phase 1 | Shrink it: QR-shared random secret + `personName` (zoom-out) | Grow it: encrypt signaling and wire messages in phase 1 (design, inventive catalyst) |
| MQTT | Delete it; git keeps the history (zoom-out, structural) | Archive behind the interface (your earlier choice) |
| Who writes the mirror | Only the compacting device (zoom-out, structural) | The editing device by default, since mobile-only vaults rarely compact (design) |
| Compaction and deletion | Each device compacts and deletes only its own prefix (zoom-out) | Any device compacts; only owners delete, after verification (structural, inventive catalyst) |
| Grace period | ~30 days (zoom-out) | 6 months, configurable (your choice), kept affordable with `StartAfter` |

### Inventive resolutions and Ideal Final Result

- **Push instead of poll:** the Nostr doorbell gives seconds over the bucket with no TURN server and no faster polling.
- **Versioning as protection:** editors can't delete, bucket versioning undoes mistakes, and only owners clean up.
- **A readable *and* encrypted backup:** write the phase-2 mirror in **rclone crypt** format (built with `@noble/ciphers`), so `rclone` can decrypt it without the plugin.
- **Save first:** a local outbox means a suspended phone never loses its last edits.
- **Ideal Final Result:** every device's vault folder is always the correct, fully merged plain-markdown vault. It converges over whatever free storage or network is available, with no component that must be trusted or online, no conflict shown to anyone, and agents' file edits merging like anyone else's.

## Goals vs. Non-Goals

* **In-Scope Goals:**
  - G1: durable backup through a user-owned S3-compatible bucket.
  - G2: mobile + desktop on the same vault, merged automatically with no conflict files.
  - Async collaboration among trusted people, with authors shown.
  - Per-file history and revert.
  - Agents editing `.md` files on disk (while Obsidian is running or closed).
  - Device-key identity and revocation.
  - Live sync within seconds when peers can connect directly.
  - Explicit migration from the current design.
* **Out-of-Scope Non-Goals:**
  - Per-folder permissions.
  - Paid infrastructure, or any hosted sync server or VM.
  - Bucket encryption in the first draft (phase 2).
  - A headless runner and agent API in the first draft (but the core is kept free of Obsidian imports).
  - Guaranteed seconds-level sync when both sides are behind strict NATs and no TURN server is set up.

## Alternatives Weighed

- **Self-hosted LiveSync on B2.** Rejected by author: line-level merge that falls back to manual conflict resolution.
- **Remotely Save / Syncthing / Obsidian Git.** Rejected by author: conflict files or manual merges. Syncthing on iOS is paid.
- **Relay.md / Peerdraft.** Rejected by author: hosted third-party servers.
- **An always-on hub server (VM, Cloudflare Durable Objects).** Rejected by author: costs money or depends on a hosted service.
- **Pure P2P with S3 only as a fallback.** Rejected: if S3 is used only when peers are offline, edits made during P2P sessions never reach the backup, which breaks G1. Switching modes also brings "is that device online?" edge cases.
- **Faster bucket polling for seconds-level sync.** Rejected: breaks free-tier request limits. Replaced by the live layer and the proposed doorbell.
- **One shared snapshot file overwritten by a leader (today's design).** Rejected: two leaders overwrite each other, and there's no backup while no leader is online.
- **MLS group encryption (OpenMLS).** Rejected: too heavy for fewer than 20 members.
- **Open, raised by reviewers:**
  - **A plain-folder durable layer.** Write the same per-device files into iCloud Drive, Google Drive, Dropbox or a Syncthing folder. \$0 with no S3 setup.
  - **A free private Git repo** as the durable layer.
  - **Encrypted Nostr events** as a short-lived mailbox for small text updates. Relays don't guarantee how long they keep events.

## Key Decisions & Staging for Next Steps

### Locked by the author

| # | Decision |
|---|---|
| 1 | Two layers, both always on when available: live (WebRTC; Nostr / LAN) and durable (S3 bucket). |
| 2 | Seconds come from the live layer. Bucket cadence is about a minute, with batched writes. |
| 3 | When NAT traversal fails, fall back to the bucket, plus an optional user-supplied TURN server. |
| 4 | Remove leader election, the mailbox backends and the single overwritten snapshot. Archive MQTT behind the signaling interface. |
| 5 | The core is built without Obsidian imports. |
| 6 | **Identity, revised again:** owners and authors are **cryptographic**, so nobody can impersonate anyone. Phase 1 scope is in §G below. |
| 7 | Bucket encryption in phase 2. |
| 8 | Catch-up = manifest + per-doc snapshots + a tail of updates. Grace period configurable, default 6 months. |
| 9 | Revert is always a new forward change, per file. |
| 10 | Only the compacting device writes the mirror. |
| 11 | Any device may compact; only owner devices delete, after verifying. |
| 12 | No existing users: clean break, no migration code, but a format header on every bucket object from day one. |
| 13 | **A1:** conflicts are resolved by computing the result from synced state (pure), never by writing fixes back. |
| 14 | **A3:** delete is a soft delete, and a concurrent edit brings the note back, with a notice. |
| 15 | **A4:** two different notes on one path → deterministic " (2)" on one of them, with a notice. |
| 16 | **A5:** a file that vanished outside Obsidian is treated as **deleted**, unless a new file has *exactly* its last-synced content, in which case it was a rename (§A5). |
| 17 | **B:** the bucket is required for backup and offline sync, behind an `ObjectStore` interface. **Attachments also travel over the live layer** (§B). |
| 18 | **E1:** Nostr doorbell + adaptive write delay, behind a feature flag, **default on**. |
| 19 | **E2:** each device uploads only its own changes, plus orphan rescue (§E2). |
| 20 | **Attachments:** bucket only when a bucket is set up; live-layer transfer only when there is no bucket. |
| 21 | **I:** one bucket folder per device; list only current members; revisit above ~10 devices. |
| 22 | **J:** edits picked up from disk are tagged "external edit" in history; agents get their own identity with the headless runner. |
| 23 | **F + H:** built in small milestones, each testable on its own (§Build plan). |

---

### Answers to round-2 comments

#### A2. What happens when the first content is *not* byte-identical?

The two devices still open **the same note**, because the doc ID comes from the path (see the ID rule below). The deterministic-start trick just doesn't remove the duplicate. Loro merges both starting texts **into that one note**, one after the other, in a fixed order (by the synthetic peer ID). Every device gets the same order.

Example: a template with a time stamp, created offline on both devices.

```
# 2026-12-15            ← from the phone (09:02)
Created 09:02
- [ ] standup

# 2026-12-15            ← from the laptop (09:05)
Created 09:05
- [ ] standup
```

- **No second file, no conflict file, no lost text.** History shows a "Merged: created on 2 devices" entry, and the user deletes the extra block by hand.
- Text typed *after* creation merges at character level as usual: each device's typing stays next to the text it was typed beside.
- **Ways to make this rarer:**
  1. When the device is online, check the bucket and peers before creating a note from a template, and open the existing note if one exists.
  2. Advise templates without per-device values (time, device name).
- **Rejected:** automatically removing "similar" duplicate lines. It's a heuristic that writes back into the CRDT and can delete lines the user wanted twice.

**Doc ID rule** (needed for A2 to work):
- `docId = hash(vaultId + path + n)`, where `n` starts at 0 and goes up while that ID is already used *by a different, live note* in the synced registry.
- Without `n`, a note renamed away from `Ideas.md` would be rejoined by a later, brand-new `Ideas.md`.
- Two offline devices that have seen the same registry pick the same `n`, so they still meet in one note.

**One more requirement:** each device also creates its own file-tree entry for the note. So the computed view must treat **two tree entries pointing at the same doc ID as one file**. This is the counterpart of A4.

#### A4. How a "different notes, same path" collision is detected

This is part of the computed view (A1), and it runs whenever the tree changes:

1. Take all visible tree entries (not in trash) under the same parent folder.
2. Normalize each name: Unicode NFC, then **lower-case**. iOS, macOS and Windows file systems treat `Ideas.md` and `ideas.md` as the same file, so the comparison must too.
3. Group the entries by normalized name.
4. Within a group:
   - **same doc ID** → the same note created on two devices (A2): show **one** file;
   - **different doc IDs** → a real collision: the entry with the earliest creation (lowest Lamport timestamp, then peer ID) keeps the name, and the others show as `Ideas (2).md`, `Ideas (3).md`, and so on.
5. The suffix exists **only on disk and in the UI**. The CRDT still says `Ideas.md` for both, so nothing is written back. If either note is renamed, the suffix disappears on every device.

Example causes: two devices rename different notes to `Ideas.md`; two devices move different `Ideas.md` files into the same folder; an agent creates `Ideas.md` while a synced note of that name is arriving.

#### A5. Renames and deletes done outside Obsidian: your rule

Your rule: **"treat it as a delete, unless the new file is exactly the old file."**

1. The disk bridge stores each file's **base**: the content hash plus Loro version at the last disk write or read, in device-local IndexedDB.
2. In one scan, file A is gone and file B is new:
   - **B's content hash equals A's base hash** → A was renamed or moved to B. It keeps its doc ID and history, as a tree move.
   - **Otherwise** → A was deleted (soft delete, so A3 applies) and B is a new note.
3. No similarity threshold, so there's nothing to tune.

| | Behaviour |
|---|---|
| Agent runs `mv A.md B.md` | Exact match → rename. History kept. |
| Agent renames *and* edits in one go (Obsidian closed) | Treated as delete + create. B starts a new history; A's history stays in the trash. If someone else edited A in the meantime, A comes back next to B (A3). |
| User deletes A in Finder | Delete. |
| Several files with identical content (e.g. empty notes) | When more than one base matches, it's treated as delete + create, so files are never paired up at random. |

**Trade-off accepted:** "rename + edit outside Obsidian" loses the link between the old and new history. That's rare, and it never loses text.

#### B. Attachments: bucket when available, live layer otherwise

Attachments are named by their content hash, so where the bytes come from doesn't matter. The same bytes are verified the same way.

| Situation | Where the attachment comes from |
|---|---|
| **Bucket set up** | **Bucket only**, even when peers are directly connected. One path, simpler to test. *(Author decision.)* |
| No bucket | Live layer only, from any peer that has it (today's probe + chunk path) |

- **Keep** `file-transfer.service.ts` (chunking, resume, "probe who has it"), but move it behind the transport-independent sync session.
- **Limits:** on mobile, cap live transfers (e.g. 50 MB per file, one at a time) so the WebView isn't killed for using too much memory. Larger files go through the bucket only, or wait for a desktop.
- **Trade-off:** about 500 lines of transfer code stay to be maintained. In return, no-bucket users get attachments, and LAN transfers are faster than a round trip through the bucket.

#### D + G. Cryptographic owners and authors: the new phase 1

Your requirement: **no one can impersonate anyone**, including owners. That brings back the cryptographic core of the original identity design, but **not** the encryption parts.

| In phase 1 | Purpose |
|---|---|
| **Device signing key** (Ed25519, `@noble/curves`), stored with `app.saveLocalStorage`, never in the vault | Proves which device wrote something |
| **Signed member log**: `add(device, person, role, loroPeerIds)` and `remove(device, cutoff)`, each signed by an owner and hash-chained | Decides who is a member and who is an owner, and maps every Loro peer ID to a device and person, so authors are proven |
| **Signed update batches**: every live message and every bucket batch is signed once by its author, and the same bytes travel on both layers | Readers reject operations whose peer ID doesn't belong to the signer. Nobody can write "as" someone else. |
| **Signed challenge when a live connection opens** (sent over the data channel) | A peer must prove it holds a member's key before any data is sent |
| **Vault secret** (random, shared by QR) used as Trystero's signaling password, with the salt bug fixed | Keeps signaling private, so a public relay can't swap connection details. **No DTLS fingerprint binding in phase 1** (avoids digging into Trystero internals). Insiders are trusted until phase 2. |
| **Owner-only actions**: changing the member log and deleting from the bucket (signed `gc-log`), backed by owner-only bucket keys that can delete | Owner rights are enforced by cryptography *and* by the storage provider |
| **QR invite** = vault secret + a one-time invite token + the person's bucket key. The new device posts its signed public key to `join-requests/`, and an owner approves it next time they're online | Async joining; the owner sees the device fingerprint before approving |

| Deferred to phase 2 | Why it can wait |
|---|---|
| Epoch keys sealed per device, bucket encryption, encrypted mirror | Only needed once data is encrypted |
| Binding the DTLS fingerprint in the live handshake | Encrypted signaling already blocks outside relays from intercepting |
| Recovery key | Offered in phase 1 (recommended), required once encryption is on |

**Costs and limits (please confirm):**
- **Effort goes back up from Small to Medium.** Most of it is the member log and its tests.
- **Snapshots:** see §G′ for the full explanation and the recommended "owner countersign" fix.
- **Removing someone:** see §R. It's one click for the owner and nothing for anyone else.
- A device whose join is still waiting for approval can edit locally. Its edits are uploaded or quarantined, and accepted automatically once approved.

#### E1. Doorbell behind a feature flag

- Flag `doorbell` (default **on**) covers both the Nostr notice and the adaptive write delay. With it off, the bucket falls back to the plain 60 s poll and 10 s / 60 s write rules.
- **Recommendation:** default on, because without it neither latency target is met when a direct connection fails. Off is useful for debugging, or for people who don't want activity timing visible on public relays.

#### E2. Orphan rescue, step by step

**The problem it solves:** a device's changes have reached other devices over the live layer, but never reached the bucket. Example: phone P makes an edit, sends it live to desktop D, then is killed, loses signal for good, or is lost **before its upload**. Now the edit exists only on D. If D's disk dies, or other devices never meet D live, the edit is gone or stuck. D won't upload it, because each device uploads only its own changes (E2), so without a rescue the backup never gets it.

**How it works:**

1. Every live update is **signed by its author** (§D+G) and numbered `(authorDevice, liveSeq)`. P's bucket batches record which `liveSeq` range they include.
2. D keeps an **"unconfirmed" list**: live updates it received from others that it hasn't yet seen in a bucket batch.
3. On each bucket poll (or doorbell), D crosses off entries now covered by P's batches.
4. If an entry has stayed unconfirmed for **15 minutes + a random 0–5 minutes** (configurable), and D is online with bucket access, D lists again (P may just have uploaded). If it's still missing, D uploads a **rescue batch**: `updates/D/<seq>` containing **P's original signed updates, unchanged**, marked "rescued for P".
5. Readers check **P's signature**, not D's. So the edit is still credited to P, and D can't alter it.

**Edge cases:**

| Case | What happens |
|---|---|
| P comes back later and uploads its own batch | Same operations twice. Loro ignores the duplicate. Compaction removes the extra copy. |
| Several devices rescue the same updates | The random delay plus the re-check before uploading make this rare. When it happens, the duplicates are harmless. |
| D received only part of P's updates (e.g. #5 but not #4) | D rescues only what it has. Readers hold #5 until #4 arrives (Loro keeps it pending), so nothing applies out of order. |
| P was removed from the vault | Updates above P's cutoff aren't rescued, and readers would reject them anyway. |
| No bucket set up | Rescue is off; nothing to rescue to. |
| P is still online, just slow (e.g. offline for 20 minutes) | D rescues; P's later upload is a harmless duplicate. Cost: one extra small file. |

**Cost:** an extra write only in the failure case. A few KB per rescue, so effectively nothing against the request budget.

---

#### R. Removing someone: simpler for the user

**Goal:** the owner clicks **Remove Alice**, confirms, and is done. Remaining members do nothing: no new QR, no settings.

**Behind the click:**

| Step | Done by | What it does |
|---|---|---|
| 1. Signed `remove(Alice's devices, cutoff)` | Owner's plugin | The cutoff is filled in automatically (Alice's last accepted batches). Removing a *person* removes all of their devices. |
| 2. Delete Alice's bucket key | Owner's plugin, through **B2's key API** | The owner device holds a B2 key that can create and delete *application keys*. The plugin also uses it to **create** a per-person key at invite time, so the owner never opens the B2 console. |
| 3. New vault secret | Owner's plugin | Generated, then **sealed separately to each remaining device's public key** and stored at `keys/<epoch>/<deviceId>`. Ed25519 signing keys convert to X25519 for this, so no second keypair is needed. |
| 4. Remaining devices switch | Their plugins, automatically | On the next bucket poll they see the new epoch, unseal their copy and move to the new signaling room. Devices without a bucket get it from any member over the live layer, after the signed challenge. Devices keep listening in the old room for 30 days, but only to hand over the new secret to members who prove who they are. |

**Options:**

| Option | User experience | Security | Cost |
|---|---|---|---|
| **a. One click: remove + bucket key + automatic secret rotation (above)** | One click; others do nothing | Alice loses bucket access, live access and visibility into signaling | Small extra: per-device sealing of a single secret, plus the B2 key API |
| b. One click without rotating the secret | One click; others do nothing | Alice can't connect (the signed challenge rejects her) or read the bucket. But she still sees signaling metadata: when members are online and their IP addresses. | Smallest |
| c. Today's plan: rotate and re-share the QR by hand | Everyone re-scans | Same as (a) | Small code, poor experience |

**Recommendation: (a).** The only new piece is sealing one secret per device, which is also the first building block of phase-2 encryption, so nothing is wasted. **Limit:** this relies on the provider's key API. B2 has one. For other providers the plugin shows "delete this person's key in your provider's console" as a one-time manual step.

---

#### G′. Snapshot trust, explained in detail

**What a snapshot is:** compaction takes many small update files (each signed by its author) and writes **one file per note** holding that note's full state and history. That's what lets a new device start quickly. The snapshot is **re-encoded** by the compacting device, so the authors' original signatures don't carry over into it. There's no practical way to keep a per-change signature inside a Loro snapshot.

**What a dishonest or buggy compacting device could do:**

| Attack or bug | Example | Who's affected |
|---|---|---|
| **Insert fake changes** credited to someone else | An editor's snapshot of `Budget.md` includes a line "approved" credited to Alice's peer ID | Only devices that load that snapshot without already having the note: new devices, and devices catching up after a long time |
| **Leave changes out** | The snapshot is missing Bob's last paragraph | The same devices. Worse, after the grace period an owner might delete Bob's update files, believing the snapshot contains them. |
| Bug (old plugin version, crash halfway through) | A broken or partial snapshot | The same, plus the same deletion risk |

Devices that already have the note aren't affected. Import ignores operations they already have, and fake additions would show up as new changes. This could be detected, but nothing detects it today.

**Options:**

| Option | How it works | Pros | Cons |
|---|---|---|---|
| a. Trust the compacting member | Signed manifest = "member X made this"; nothing checks it | Simplest | Both attacks above are possible. Deletion can rely on a bad snapshot. |
| **b. Owner countersign** | Any device may compact and publish an *unverified* manifest. An owner device then **checks it by rebuilding**: start from the previous verified snapshot, apply the signed update files the new manifest claims to cover, and compare with the snapshot (same version vector + same content hash, per note). If they match, the owner adds a signature. Then: **(1) new devices start only from owner-verified manifests**, and **(2) deletion only happens after verification.** | Catches fake *and* missing changes. Reuses the check owners must do before deleting anyway (decision 11). Any device still does the heavy compaction work. | The owner device downloads and rebuilds changed notes, which is fine on desktop and slower on a mobile-only owner. New devices may start from a slightly older verified manifest plus a longer tail of updates, which costs a few more downloads. |
| c. Only owners compact | Only owners write snapshots | Simple trust | Reverses decision 11. Compaction stalls when owners are offline, and the mirror goes stale. |

**Recommendation: (b).** It keeps "any device compacts" and closes the impersonation gap you care about. The only extra work is a signature on a check the owner already runs before deleting.

---

### Build plan: small milestones, each testable on its own (F + H)

Rules for every milestone:
- It ships something usable, or at least testable.
- It has a clear exit test.
- It never needs a later milestone to be correct.
- **Nothing deletes data until milestone 7.**

```mermaid
flowchart LR
    M0["M0 Foundations"] --> M1["M1 Correct merges"]
    M1 --> M2["M2 Bucket sync, own devices"]
    M2 --> M3["M3 Snapshots + mirror"]
    M2 --> M4["M4 Member list + invites"]
    M4 --> M5["M5 Collaboration + history"]
    M3 --> M6["M6 Owner verification"]
    M5 --> M6
    M6 --> M7["M7 Verified deletion"]
    M2 --> M8["M8 Live layer (LAN + internet)"]
    M8 --> M9["M9 Doorbell + rescue"]
    M4 --> M8
```

| # | Milestone | In scope | Visible to the user | Exit test |
|---|---|---|---|---|
| **M0** | Foundations | Core boundary (lint: no `obsidian` imports in core, Node smoke test). `ObjectStore` interface + in-memory store. Format header. **Multi-device simulation harness** with injected faults (drop, reorder, duplicate, crash). Local log buffer + "Export diagnostics". | Diagnostics export | The harness runs 3 simulated devices with random edits and faults, and they converge (identical content hash). |
| **M1** | Correct merges (no network) | A1–A5 rules: computed tree view, doc ID rule, deterministic first content, soft delete + edit wins, " (2)" collisions, 3-way disk bridge with stored base, external-edit tag. | Notices ("restored because…", "merged from 2 devices") | Harness property tests: random concurrent creates, renames, deletes, edits and external disk edits → identical trees, no conflict files, no lost text. Plus the daily-note template case. |
| **M2** | Bucket sync, your own devices | Per-device append-only update files (only your own changes). Polling + `StartAfter`. Local outbox. Device signing key + signed batches. Attachments through the bucket. Backup status ("Backed up 40 s ago / 3 not backed up"), bucket error notices, "Check bucket" (permissions, versioning, lifecycle). **No compaction, no deletion.** | Phone ↔ desktop sync through B2; backup status | Real phone + desktop on B2: edits in both directions within ~2 min. Killing the phone mid-edit loses nothing (outbox). The harness against the in-memory store passes. |
| **M3** | Snapshots + catch-up + mirror | Compaction writes per-note snapshots + an unverified manifest. Fresh-device catch-up (manifest + snapshots + tail). Mirror written by the compacting device. **Still no deletion.** | Fast setup of a new device; readable `mirror/` | A fresh device gets the full vault from manifest + tail. Mirror content matches the vault. |
| **M4** | Member list + invites | Signed, hash-chained member log (owner/editor). Peer ID → device → person mapping. QR invite + `join-requests/` + owner approval. Per-person B2 keys created through the key API. Quarantine for unverified batches, re-checked automatically. | Invite a person or link a device; pending-approval state | Second person joins while the owner is offline (approved later). Batches signed by a non-member are quarantined, then accepted after approval. Impersonation attempts are rejected in the harness. |
| **M5** | Collaboration + history | Authors in history. Per-file history view with revert as a new change. One-click **Remove** (§R) with automatic secret rotation. Divergence check. | Who changed what; revert; remove a member | Two people edit async through the bucket. Revert syncs to everyone. After a removal, the removed device can't read, connect or write, and the others needed no action. |
| **M6** | Owner verification | Owner countersigns manifests by rebuilding them (§G′). New devices prefer verified manifests. | "Snapshot verified" in diagnostics | Harness: forged and missing-change snapshots are detected and never verified. |
| **M7** | Verified deletion | Owner-only cleanup after verification + grace period (6 months, configurable) + nothing younger than 24 h. Signed `gc-log`. Lifecycle-rule check. | Storage reclaimed; storage usage display | Harness: no data loss under concurrent compaction, crashes and slow devices. Old update files actually free up space on B2. |
| **M8** | Live layer | Transport-independent sync session. Nostr signaling (MQTT archived), WebRTC hardening (reconnect, resume on mobile), the existing LAN server on the same session, signed challenge, "Direct / Via backup" + per-peer state, attachments over live **only without a bucket**. | Changes within seconds when devices can connect directly | Two devices on different networks get each other's edits in < 5 s. LAN works with no internet. Peers that can't connect directly fall back to the bucket. |
| **M9** | Doorbell + orphan rescue | Nostr doorbell + adaptive write delay (feature flag, default on). Orphan rescue. Usage counters vs free tier. | Seconds via the bucket when direct connection fails | Collaborators behind carrier NAT see each other's edits in ~2–5 s. Killing a phone after a live send: its edit reaches the bucket through rescue. |
| **Phase 2** | Encryption | Epoch keys sealed per device (built on §R's sealing), encrypted bucket + encrypted mirror (rclone-crypt format), DTLS binding, recovery key required. | Encrypted backup | Bucket contents are unreadable without a member key; rclone can decrypt the mirror with the recovery key. |

**Release points (suggested):**
- **R1 = M0–M3:** single-user backup and phone ↔ desktop sync. This meets G1 and G2.
- **R2 = M4–M7:** async collaboration with safe cleanup.
- **R3 = M8–M9:** collaboration within seconds.

**Order trade-offs to check:**
- Seconds-level sync arrives last (R3).
- Single-user sync works within ~1–2 minutes from R1 onwards.
- **During R1–R2 the existing LAN sync is switched off**, because it runs on the old sync path. If you want LAN earlier, move M8's LAN part right after M2, at the cost of building the transport-independent session sooner.

---

### Frozen (2026-12-15)

The author approved all remaining recommendations, and the brief is frozen:

| # | Decision |
|---|---|
| R | Removing someone: one click, with automatic secret rotation, using B2's key API (manual key deletion on providers without one). |
| G′ | Snapshot trust: owner countersign. New devices start from verified manifests; nothing is deleted before verification. |
| P | Build order: R1 = M0–M3, R2 = M4–M7, R3 = M8–M9. LAN sync stays off until R3. |
