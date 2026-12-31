> [!IMPORTANT]
> **Status: Frozen (2026-12-15).** High-level design for the serverless sync redesign. Read it together with [serverless-sync-concepts-brief.md](serverless-sync-concepts-brief.md). **Where the two differ, the brief's "Key Decisions" section wins** (for example identity, attachments, deletion and the build plan).
> For implemented release designs, see [serverless-sync-r1.md](serverless-sync-r1.md) (R1, M0–M3) and [serverless-sync-r2.md](serverless-sync-r2.md) (R2, M4–M7; supersedes brief decisions 7, 10, 11, G′, and R step 2).

# Obsidian Sync: Working Back From the Goals

## 1. Goals and what each one needs

| Goal | What has to be true |
|---|---|
| **G1 Durable backup** | Every edit reaches durable storage within seconds, **without depending on any one personal device being online**. The backup can be read **without the plugin** (plain markdown) and has version history. |
| **G2 Same vault on mobile, merges like Google Docs** | Mobile can sync while desktop is **asleep or off**. Text merges at the character level **in the live editor**. **No conflict files are ever created**, whether from text, renames, same-path creates, or delete-vs-edit. |
| **O1 Multi-person collaboration** *(optional)* | Each person has their own identity. Access is granted per vault (later per folder) and can be revoked. Edits are attributed to their author. Presence is shown. |
| **O2 Agents edit outside Obsidian** *(optional)* | Edits made to files on disk while Obsidian is **closed** merge in without losing anyone's work. Ideally there is also a headless client or API, so agents don't need Obsidian at all. |

## 2. Does the current design meet them?

**Short answer: the CRDT choice (Loro, one doc per note) is right. The topology, the conflict policy and the way disk edits enter the CRDT are not.**

| Goal | Verdict | Why (from the code) |
|---|---|---|
| G1 | ⚠️ Partial | S3 snapshots are uploaded only by the **elected leader** on a timer ([s3-sync.service.ts](../../src/adapters/storage/s3-sync.service.ts#L210-L215)). If no leader is online, nothing is backed up, and anything since the last snapshot can be lost. Backups are CRDT binaries, so they can't be read without the plugin. The Firebase/Upstash mailbox is a delta queue, not a backup. |
| G2 | ❌ Not met | (a) Pure P2P needs both peers online at once. Mobile OSes suspend WebRTC/MQTT in the background, so sync falls back to the optional mailbox. (b) The design **creates conflict files**: `" (Conflict - <peer>)"` in [conflict-resolver.ts](../../src/core/engine/conflict-resolver.ts#L149). This fires when the same path is created on two devices, e.g. the same daily note made offline on phone and laptop. (c) Changes made on disk are applied with **mtime last-writer-wins plus `text.update(diskContent)` against the current CRDT head** ([vault-reconciler.service.ts](../../src/core/reconciler/vault-reconciler.service.ts#L680-L712), [loro-syncable-document.ts](../../src/adapters/obsidian/loro-syncable-document.ts#L85-L91)). If remote changes were imported before the local disk change is read, the diff **reverts those remote changes**. That is silent data loss, not a merge. |
| O1 | ⚠️ Partial | Each install has a `deviceName` (set in [settings.ts](../../src/settings.ts#L205-L208)), used for presence, cursors and signaling. It is a **device label, not a person**: it isn't verified (anyone with the `secretKey` can claim any name), there's no person→devices grouping, and it isn't stored as the author of edits in history. The shared `secretKey` is still the only access control: no revocation, no permissions. |
| O2 | ❌ Not met | Same LWW/revert problem as G2(c), and edits are only noticed while Obsidian is running. The core imports `obsidian` (9 files in `src/core`), so it can't run headless. |

**Complexity risk:** five transports (LAN server, WebRTC, MQTT/Trystero, Firebase/Upstash mailbox, S3), plus leader election and a "Master Reset" command for sync loops. Each one adds failure modes, and none of them, alone or combined, guarantees G1 or G2.

## 3. Constraints (v3, 2026-12-13)

- **\$0 for every user:** no paid VM and no paid service is ever required.
- **Public signaling servers are allowed** (free Nostr relays, public STUN). They help devices find each other and never store notes. No hosted *sync* service.
- **Backup is optional:** any S3-compatible bucket (B2, R2, MinIO…). Users stay under 10 GB or pay their provider themselves.
- **Latency:** single user, phone ↔ desktop: **within a minute**. Collaboration: **within seconds**.
- **Security:** the shared `secretKey` is replaced by per-device keys and a signed member list (§7). Bucket encryption is designed now and turned on in a later phase.
- **In the first draft:** G1, G2 and async collaboration with trusted people. **Out of scope:** per-folder permissions.

## 4. Existing tools checked against the constraints

| Tool | \$0 / no hosted sync server | Merges without manual conflicts | Agents / headless |
|---|---|---|---|
| Self-hosted LiveSync (CouchDB or S3 mode) | ✅ (S3 mode with B2) | ❌ Line-level auto-merge; falls back to manual resolution when edits overlap | ⚠️ Only while Obsidian runs (or via a separate bridge tool) |
| Remotely Save (S3/B2) | ✅ | ❌ File-level; newer file wins | ❌ |
| Syncthing | ✅ (iOS client is paid) | ❌ Creates `.sync-conflict` files | ✅ |
| Obsidian Git | ✅ (if the git host counts as storage) | ❌ Manual merge conflicts | ✅ |
| Relay.md, Peerdraft (CRDT-based) | ❌ Hosted third-party servers | ✅ | ⚠️ |

> [!NOTE]
> **No existing tool meets "free + no third-party server + never resolve conflicts by hand".** Self-hosted LiveSync on B2 is the closest ready-made option; you'd accept occasional manual conflicts. That makes building your own justified.


## 5. Revised design (v3): two layers, no server

```mermaid
flowchart LR
    subgraph Devices
        D["Obsidian Desktop"]
        M["Obsidian Mobile"]
        C["Collaborator's Obsidian"]
    end
    N["Public Nostr relays<br/>signaling only"]
    B[("S3-compatible bucket<br/>optional: durable log + md mirror")]
    D <-- "live: WebRTC, seconds" --> M
    D <-- "live: WebRTC" --> C
    D -. "find peers" .-> N
    M -. "find peers" .-> N
    C -. "find peers" .-> N
    D -- "durable: about once a minute" --> B
    M -- "durable" --> B
    C -- "durable" --> B
```

Both layers carry **the same Loro update bytes**, and Loro import ignores duplicates. Running both at once is therefore safe, and there's no mode switch.

| Layer | Purpose | Speed | Needs |
|---|---|---|---|
| **Live** | Collaboration, cursors, fast phone ↔ desktop | Seconds | Another peer online right now. WebRTC with Nostr signaling (internet) or the existing local server (LAN). |
| **Durable** | Backup, catch-up when peers are offline | About a minute | An S3 bucket (optional). |

### Pillars

1. **Merging:** Loro on each device, never on a server. Both layers move `doc.export({ mode: 'update', from: lastSentVersion })` bytes, and the receiver calls `doc.import(bytes)`. Order and duplicates don't matter. After import, the disk bridge writes the `.md` file or patches the open editor.
2. **Live layer.**
   - Internet: swap Trystero's MQTT strategy for its **Nostr strategy** (free public relays). Keep the existing WebRTC code and public STUN.
   - LAN: keep the existing local server.
   - Only signaling goes through Nostr (connection offers and network addresses, under a room name hashed from the vault secret). **Note text never goes over Nostr**, because public relays are readable by anyone and there's no encryption yet.
3. **NAT traversal: try, then degrade, never fail.**
   - WebRTC with STUN gets through most home and office NATs ("hole punching").
   - It fails when *both* sides are behind strict NATs. This is common on mobile carriers, which put many phones behind one shared public address (carrier-grade NAT).
   - When the direct connection fails, the peers keep syncing through the bucket at bucket speed, and the UI shows "Direct" or "Via backup (slower)".
   - Users who want seconds anyway can add their own TURN relay server through the existing `iceServersJSON` setting.
   - Without a bucket and without a direct connection, sync waits until the peers meet on LAN or connect directly. Show this state clearly in the UI.
4. **Durable layer (bucket protocol):** per-device append-only update files, plus snapshots so a new device never replays from the start. Details, including how the file tree syncs, in §6. (Today one shared `state/latest.loro` is overwritten by whichever device is leader, so two leaders can wipe each other.)
5. **No conflict files, editor bound to the CRDT, 3-way disk bridge:** unchanged from v1. These are required for correctness.
6. **What gets removed:** leader election, the Firebase/Upstash mailbox, the shared `secretKey`, the single overwritten S3 snapshot, and P2P chunk transfer for binaries (binaries go to the bucket when one is set up, otherwise over the live layer).

### Request budget (the "free-tier limits" check)

Rules: **seconds come from the live layer, never from polling the bucket faster.** Bucket writes are batched.

- **Write:** one file containing every change made since the last write. It's sent 10 s after the last edit, at most once per 60 s while typing continues, and once more when the app goes to the background.
- **Poll:** one list request per 60 s while the app is in the foreground, plus one on launch and on resume. Nothing while in the background (mobile apps are suspended anyway).
- **Download:** only update files whose counter the device hasn't already received.

Worst case per device, for 8 hours of active use per day:

| Operation | Per device per day | B2 (current pricing: API calls free; older free cap 2,500/day for class B and C) | Cloudflare R2 free (1M writes + 10M reads per month) |
|---|---|---|---|
| Writes | ≤ 480 (realistic ~100) | Free | ~1.5% of the monthly quota per device |
| Lists | ~500 | Fits even the old cap | Negligible |
| Downloads | ≤ other devices' writes, minus what arrived live | Fits the old cap for 2–3 devices | Negligible |

Polling every 3 s instead would mean ~10,000 lists per device per day, which breaks the old B2 cap. That's why seconds come from WebRTC.

### What seconds cost on top of minutes

| Piece | Effort | Notes |
|---|---|---|
| Add Nostr signaling as the default; archive MQTT | Small | Trystero ships a Nostr strategy, and the adapter pattern already exists ([trystero-adapter.ts](../../src/adapters/network/trystero-adapter.ts)). **Keep the signaling interface.** Move the MQTT adapter to `src/adapters/network/archived/`, out of the build and settings but compiled in CI so it doesn't rot. |
| Stable WebRTC sessions (reconnect, ICE restart, resume on mobile) | Medium | The main new work. Mobile suspends connections in the background, so reconnect on resume. |
| Send updates and cursors over the data channel | Small | Already exists for LAN and WebRTC. |
| "Direct / via backup" status and degrade path | Small | Falls out of running both layers. |
| **Total** | **Medium** | Mostly hardening code that already exists, not new architecture. |

## 6. Durable layer in detail: file tree, versions, compaction

### What gets synced

The data model stays as it is today: **one vault doc** (the file tree plus the registry of names, hashes and binary pointers) and **one Loro doc per note**. Binaries are stored separately by content hash. The vault doc syncs exactly like note docs, so creates, renames, moves and deletes travel the same way as text edits.

### Terms (plain English)

- **Version vector** (Loro): "how many operations I've seen from each device", e.g. `{laptop: 1200, phone: 340}`. Comparing two version vectors tells you exactly what one side is missing.
- **Frontier** (Loro): the same information in compact form, the IDs of the latest operations. Used to label a point in history ("the note as it was at frontier F").
- **Bucket vector** (ours): "how many update files from each device a snapshot already contains", e.g. `{laptop: 41, phone: 17}`. It works at the file level, so a device can decide what to download from the bucket listing alone.

### Bucket layout

```
<vaultId>/
  members/log/<seq>-<hash>         signed member list (§7)
  keys/<epoch>/<deviceId>          vault key sealed to each device (§7, phase 2)
  updates/<deviceId>/<seq>         one batch: [(docId, Loro update bytes)…], signed by the device
  snapshots/docs/<docId>/<hash>    full Loro snapshot of one doc (content-addressed)
  snapshots/manifest/<deviceId>/<n>  { bucketVector, docId → snapshot hash }
  blobs/<sha256>                   attachments
  mirror/<path>.md                 plain-text copy (only while bucket encryption is off)
```

`<seq>` and `<n>` are zero-padded (e.g. `000000042`), so keys sort in order and listing can resume from the last key seen.

| Folder | What's in it | Written by | Why it's needed | Value | Deleted when |
|---|---|---|---|---|---|
| `members/log/` | Signed add/remove entries | Owners only | Decides who may connect, write and get keys. Must live outside the CRDT so editors can't grant themselves access. | Trusted access without a server; revocation | Never (it's tiny) |
| `keys/<epoch>/` | Vault key sealed separately to each member device | An owner, at invite and at revocation | Phase 2 encryption: each device can unwrap only its own copy | Bucket provider sees only ciphertext; revocation is a key change | Old epochs after compaction re-encrypts their data |
| `updates/<deviceId>/` | Batches of Loro changes, one file per push | Only that device (its own prefix) | The durable log of every change since the last snapshot. Per-device prefixes mean no two devices ever write the same key. | Backup within about a minute; offline devices catch up; no write races | After the grace period, once a manifest covers them (§6 Compaction) |
| `snapshots/docs/` | Full state of one note or the vault tree, history included | The device that compacts | Lets a new or long-offline device start from recent state instead of replaying every update | Fast catch-up and bounded file count; one note's snapshot is re-uploaded only when that note changes | When no kept manifest refers to it |
| `snapshots/manifest/` | The bucket vector plus a docId → snapshot-hash table | The device that compacts | The single starting point for catch-up | One small download tells a device what to fetch | Keep the newest K (e.g. 10), delete older |
| `blobs/` | Attachments, named by content hash | The device that added or changed the attachment | Binaries can't be CRDT-merged; content addressing removes duplicates | Images/PDFs sync without bloating the CRDT; old versions stay for history | When neither current state nor kept history refers to it |
| `mirror/` | Plain `.md` copy of each note | The device that compacts (always), plus the device that made an edit (optional, faster) | A backup you can read without the plugin | Recover with any S3 browser even if the plugin is gone | Kept in step with the tree on each compaction; turned off by encryption |

**Who writes the mirror:** the **device that compacts** rewrites the mirror for every note that changed since the previous manifest, and removes mirror files for deleted or renamed notes. It has just imported everything up to the manifest, so the mirror matches a known, complete state. Optionally, the editing device also writes `mirror/<path>.md` right after its push, for freshness. If two devices edit concurrently, that quick copy may be missing the other device's edit for a while, and the next compaction overwrites it with the merged text. The mirror is a convenience copy; the source of truth is always snapshots + updates.

### How a device catches up (no replay from the start)

1. Read the **newest manifest** (one list + one download).
2. For each doc it needs, download the snapshot named in the manifest, but only if its local copy isn't already at least that new. Docs are fetched on demand, so mobile doesn't download 10,000 notes at once.
3. List each device's `updates/<deviceId>/` **starting after the last key already seen** (S3 `ListObjectsV2` with `StartAfter`). This costs one request per device prefix no matter how many old files are kept. Download only files with a `seq` higher than the manifest's bucket vector for that device, and skip any whose changes already arrived over the live layer.
4. `import()` everything. Order doesn't matter.

A fresh device therefore does: one manifest + the snapshots + a short tail of recent updates. Never the whole history of update files.

### Compaction (no leader)

- Any device that has imported everything up to bucket vector V may write a new manifest for V.
- It uploads snapshots **only for docs that changed** since the previous manifest. Snapshots are content-addressed, so unchanged notes are never re-uploaded.
- Several devices compacting at once is harmless: they produce equivalent manifests, and readers take the newest.

### Reclaiming space after compaction

Yes, old entries are deleted so space is reclaimed, but only once they're both **covered** and **old**:

| Object | Deleted when |
|---|---|
| Update file | A kept manifest covers it **and** it is older than the grace period (**configurable, default 6 months**) |
| Doc snapshot | No kept manifest refers to it |
| Manifest | It isn't among the newest K (default 10) |
| Blob | Neither the current state nor kept history refers to it |

- **What the 6-month grace period buys:** history already lives inside the snapshots, so the grace period isn't history retention. It's a **safety net**. If a buggy or corrupted snapshot is ever written, the raw updates from the last 6 months can rebuild it. It also lets a device that was offline for months catch up incrementally rather than re-downloading snapshots.
- **Cost of 6 months:** about 100 small batches per device per day → ~18,000 files per device. At a few KB each that's tens of MB, well inside 10 GB. Listing stays at one request per device because of `StartAfter`.
- **B2 caveat (important):** deleting through the S3 API on a versioned bucket only *hides* the file, and hidden versions still count toward storage. The setup guide (or the plugin, through B2's API) must add a **lifecycle rule** that permanently removes hidden versions after N days. Without it, no space is ever reclaimed. Other providers need the equivalent setting (or versioning turned off).
- Trigger: when more than ~200 update files have built up, or once a day, by a device that is in the foreground on Wi-Fi.

**Snapshots keep full history** (Loro's normal snapshot includes the change log). Old history is trimmed only if the user turns it on (§8).

## 7. Identity, trust, encryption and revocation

### Problems with the current shared `secretKey`

- It is the room name, the encryption password and the access control all at once. Anyone who ever saw it has permanent access. Revoking one person means changing it on every device.
- PBKDF2 uses the first 16 bytes **of the secret itself** as the salt ([security.ts](../../src/security.ts#L12-L18)). That isn't a real salt and adds nothing against guessing.
- AES-GCM covers only MQTT and config-share messages. **Bucket data is stored as plaintext.**
- WebRTC's built-in encryption (DTLS) only protects the connection if the fingerprints swapped during signaling can be trusted. Over public Nostr relays, a relay could swap them and sit in the middle.

### Proposed model

| Piece | What it is |
|---|---|
| **Device key** | Each device makes a signing keypair (Ed25519) and a key-exchange keypair (X25519) on first run. The private keys never leave the device. The device ID is a short fingerprint of the public key. Use `@noble/curves` (audited, pure JS) so behavior is the same on desktop, Android and iOS. **Stored in Obsidian's per-device local storage, never in `data.json` inside the vault.** Otherwise a copied vault folder would clone the device's identity, and with it the Loro peer ID. |
| **Person** | `personId` + `displayName` + `color`, plus the list of device keys that belong to that person. Linking a new device of your own is just an invite marked "same person". |
| **Member list** | A small **append-only log of signed entries**: `add(device, person, role)` and `remove(device)`. Each entry is signed by an owner. Roles: `owner` (can add and remove) and `editor`. Stored in the bucket and exchanged over the live layer. It is kept **outside** the CRDT, because "who may write" must not be something any writer can change. |
| **Vault ID** | Random and public. It names the bucket prefix and, combined with the current epoch, the signaling room. It is **not** a secret. |
| **Vault key (epoch key)** | A random 256-bit AES-GCM key per *epoch*. It is sealed to each member device's X25519 key and stored at `keys/<epoch>/<deviceId>`. A new epoch starts at every revocation. |

### Does this work on mobile?

Yes.
- Obsidian mobile runs plugins in a WebView (WKWebView on iOS, System WebView on Android). `@noble/curves` is plain JavaScript with no native code, so it runs there unchanged. Signing and key exchange take about a millisecond on a phone, and they happen only at connect time and once per bucket push, not per keystroke.
- AES-GCM (phase 2) uses the built-in `crypto.subtle`, which both WebViews support.
- **Limit:** a plugin can't reach the phone's hardware keychain (Secure Enclave / Android Keystore). The private key sits in app-private storage, so anyone with an unlocked or rooted phone can read it. That's the same level of protection Obsidian gives your notes on that phone, so it's acceptable.

### What if a device's key is lost?

A device key is only a **login for that device**. It doesn't hold any data that exists nowhere else: notes live on the other devices and in the bucket, and the vault key is sealed separately to every device. Losing a key means re-joining, not losing data.

| Situation | What happens |
|---|---|
| Reinstall, cleared app data, new phone, **and you still have another device** | The device makes a new key and joins as a new device through **"Link my device"** from one of your own devices (same person, no owner needed if that device is an owner; otherwise an owner approves). Then remove the old device ID from the member list. |
| **Editor** lost all their devices | An owner sends a new invite. |
| **Owner** lost all devices, but other owners exist | Another owner re-invites them as an owner. |
| **Only owner** lost all devices, **has the recovery key** | Enter the recovery key on a new device. It holds an extra owner key, so the device can sign itself back in and (phase 2) unwrap the vault key. |
| Only owner, no recovery key, **phase 1 (not encrypted)** | The data is safe: it's in the bucket and on every member's device. But the member list is frozen. Any member can **"start a new vault from this one"** (new vault ID, they become owner) and re-invite people. |
| Only owner, no recovery key, **phase 2 (encrypted)**, no other member devices left | **The bucket can't be decrypted. Data is lost.** So turning on encryption **requires** saving a recovery key, and the plugin re-checks this periodically. |

### Handshakes

- **Live connection:** right after WebRTC connects, each side sends `sign(deviceKey, challenge ‖ its DTLS fingerprint)`. The other side checks the signature, checks that the device is in the member list, and checks that the fingerprint matches the actual connection. Anything else is disconnected. This defeats a malicious signaling relay without trusting Nostr.
- **Signaling privacy:** connection offers are encrypted with a key derived from the epoch key (Trystero's `password` option does this). The room name rotates with each epoch.
- **Bucket writes:** every update file and manifest is signed by its device. Readers ignore files from non-members. Someone holding bucket credentials but not a member key can delete files, but can't inject edits.

### Invites (replace "type the secret key")

1. An owner clicks **Invite** and gets a single-use code (QR or link) that expires in, say, 24 hours.
2. The new device uses the code to reach the owner, through the code-derived signaling room or by leaving a request in the bucket. It sends its public keys plus proof that it has the code.
3. The owner's device shows **"Alice's iPhone wants to join. Key fingerprint: 3F7A…"**. Approve → signed `add` entry, and the vault key is sealed to the new device. Bucket credentials, if any, travel encrypted inside this exchange.

### Revocation

1. The owner appends a signed `remove(device or person)`.
2. A new epoch key is generated and sealed only to the remaining devices. New data, signaling and the room name all use it.
3. If the bucket is shared, the owner also rotates the bucket access key (B2 application keys can be deleted and re-created per person) and sends the new one encrypted to the remaining members.
4. **Limit, stated plainly:** a removed member keeps whatever they already synced. No system can take back data already copied. They get nothing new, and their later edits are rejected.

**Concurrent owner actions:** if two owners edit the member list at once, merge both, and a removal beats an add. Losing every owner device locks the vault's member list, so owners are asked to save a **recovery key** (a printed phrase that holds an extra owner key).

### Phasing

| Phase | Turns on | Why this order |
|---|---|---|
| **1 (first draft)** | Device keys, signed member list, signed live handshake, invites, revocation. Signed bucket files, with a format header that already reserves an encryption field. | Fixes the `secretKey` problem now. Not much more work than the unsigned members map in v3, and no later migration of the format. |
| **2** | Bucket encryption with epoch keys, encrypted signaling, recovery key. | The bucket provider sees only ciphertext. **Trade-off:** the plain markdown mirror can't exist while encryption is on. Instead, a local "export decrypted backup" command and the headless runner can produce plain files. |
| Not planned | MLS, a group-messaging encryption standard (OpenMLS) | Built for groups of hundreds with frequent membership changes. Too heavy for <20 members. |

## 8. History and revert (per file)

- **Per-file history comes for free:** each note is its own Loro doc with its own change log. The existing history view and history collator already group changes into sessions. Add the author (from the member list) and the time to each session.
- **Viewing an old version:** check out the doc at a frontier, read-only. This already exists as `checkout` / `getContentAt`.
- **Revert = a new change that restores old content.** Never rewind history. Take the text at frontier F and apply it as a new edit (`text.update(oldText)`). That way:
  - it syncs to everyone like any other edit;
  - the revert itself shows up in history and can be undone;
  - someone editing at the same moment gets a merge, not a lost edit.
- **File-tree history:** rename, move and delete live in the vault doc's history. "Restore deleted note" puts back the tree entry and registry entry, and the note doc still has its full content.
- **Attachments:** history is a list of content hashes. Reverting points the file back to an old hash. Blobs that history still references aren't deleted by garbage collection until history is trimmed.
- **Named restore points (optional):** "mark the vault as of now" stores a manifest of every doc's frontier. Restoring applies per-file reverts in one batch.
- **History growth:** keep full history by default. An optional setting keeps only daily checkpoints for changes older than N months, using Loro shallow snapshots. Trimming is never automatic.

## 9. Effort summary

The base is G1 + G2 for a single user: bucket protocol with snapshots and compaction, no-conflict merge rules, editor binding, disk bridge.

| Add-on | Effort | In first draft? |
|---|---|---|
| Identity phase 1 (device keys, signed member list, handshake, invite, revoke) | Medium | **Yes** |
| Per-file history with author + revert as a new change | Small (view and checkout exist) | **Yes** |
| Live layer over the internet (Nostr + WebRTC hardening; MQTT archived) | Medium | **Yes** |
| Agents editing files on a machine running Obsidian | ~0 (comes with the disk bridge) | **Yes** |
| Bucket encryption (phase 2) | Small–Medium (keys already exist) | Next |
| Headless runner (agents without Obsidian) | Medium | Later; design the core for it now |
| Agent API / MCP | Small, once the runner exists | Later |
| Per-folder permissions | Large | **No** |

## 10. Decisions to lock

Accepted in review:
1. **Two layers, both always on when available:** live (WebRTC; Nostr signaling for internet, local server for LAN) and durable (optional S3 bucket).
2. **Seconds come from the live layer only.** Bucket cadence is about a minute, with batched writes.
3. **When NAT traversal fails, fall back to the bucket**, plus an optional user-supplied TURN server.
4. **Remove** leader election, the mailbox backends and the single overwritten snapshot. **Archive** MQTT behind the signaling interface.
5. **Core built without Obsidian dependencies.**

New, to confirm:

6. **Replace the shared `secretKey`** with device keys + a signed, owner-controlled member list + single-use invites + epoch-key revocation (phase 1 in the first draft).
7. **Bucket encryption in phase 2.** While it is on, the plain markdown mirror is replaced by a local decrypted export.
8. **Catch-up = newest manifest + per-doc snapshots + a tail of updates.** Leaderless compaction. The update-file grace period is **configurable, default 6 months**. Listing resumes from the last key seen (`StartAfter`), and a bucket lifecycle rule makes deletion actually free up space.
9. **Revert is always a new forward change**, per file, with full history kept by default.
