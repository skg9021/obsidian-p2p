# Serverless Sync R2: Members, Collaboration, Encrypted Bucket, Owner Snapshots, and Safe Cleanup

*   **Author:** skg9021
*   **Status:** Proposed
*   **Date:** 2026-12-20
*   **Revised:** 2026-12-25 (incorporates bucket encryption under a single shared credential, owner-only compaction, clean break from R1 development builds, and EGM Stages 5–9 review resolutions).
*   **Predecessors:** [serverless-sync-concepts-brief.md](serverless-sync-concepts-brief.md) (frozen; its Key Decisions win over the high-level design, except where Key Decisions below state they are superseded), [serverless-sync-design.md](serverless-sync-design.md) (frozen high-level design), [serverless-sync-r1.md](serverless-sync-r1.md) (R1 design; its decisions D1–D12 are inherited unless this doc states otherwise).
*   **Scope:** Release R2 = milestones M4–M7 of the brief's build plan. R3 (M8–M9: live layer, doorbell push signaling, and orphan rescue) has its own design doc. Bucket encryption is in scope (D16). The rest of Phase 2 (encrypted readable mirror, hidden object names and sizes, DTLS fingerprint binding for live WebRTC peers) is out of scope.

--------------------------------------------------------------------------------

## Overview

R1 gives one person bucket sync between their own devices. R2 makes that safe to publish and adds trusted collaborators. After R2:

*   **Only members' edits count.** A signed, hash-chained **member log** in the bucket lists every device, which person it belongs to, and whether that person is an **owner** or an **editor**. Each device applies a bucket batch only if its signer is a member and every Loro peer ID in it belongs to that signer. Batches that fail the check are **quarantined** (kept unapplied and re-checked automatically when the member log or adopted cutoffs change), not silently dropped.
*   **People join without being online at the same time.** An owner creates an invite QR. The invitee's device posts a signed join request to the bucket, and an owner approves it the next time one of their devices is online. Linking another device of your own works the same way.
*   **History shows who wrote what.** Each history session carries the person's name and device name. Revert stays a new forward change, and it syncs to everyone.
*   **The bucket is encrypted under epoch keys, while storage uses one shared credential.** Each vault has a random **vault secret** per epoch, sealed to each active member device. Enveloped vault payloads and attachments are encrypted with a key derived from that secret. Storage access uses **one shared bucket credential** with no per-person keys and no provider key API, so it works identically on every S3-compatible provider. A leaked bucket credential or invite QR exposes only ciphertext and storage metadata (object names, sizes, timing, and plaintext envelope headers).
*   **Removing someone takes one confirmed action.** The owner selects Remove and confirms. The plugin records the removal in the member log and rotates the vault secret to the remaining active devices. Removed devices cannot decrypt anything written under the new epoch, and every member quarantines their later edits above the cutoff unless adopted. Other members take no action.
*   **New devices start only from owner snapshots.** Only owner devices compact. An owner builds snapshots only from member-checked update files and earlier owner snapshots, so an owner-signed manifest needs no further verification. Every device loads snapshots only from owner manifests.
*   **Covered update files and old snapshots are reclaimed weekly.** Only owner devices delete, about once a week, and only objects that an owner manifest covers (via a vault-wide watermark), that are older than the grace period (default 6 months, configurable), and that are at least 24 hours old. Every cleanup run writes an O(1)-size signed `gc-log`. R1's plaintext `mirror/` (human-readable backup copies of markdown notes) is no longer written (D17). Attachments (`blobs/`), `members/log/`, `gc-log/`, and full CRDT note history are not deleted in R2.

R2 still has no live layer. Sync speed stays at R1's target of about 2 minutes. R1 plus R2 together form the **first version published to users** (R1 decision D3). Vaults made with unpublished R1 development builds are recreated rather than migrated (D24).

## The Problem

R1 works for one person, but it has gaps that make it unsafe to publish and unusable for more than one person:

1.  **Anyone with the bucket key can write edits (R1 decision D3).** In R1 a batch is accepted if it is signed by the key whose hash is its device ID. Anyone holding the bucket credentials (for example, from a photo of the link QR) can create a new device key and upload edits that every device applies. R1 accepted this only because R1 is never published on its own.
2.  **The Loro peer IDs in a batch are not checked against the signer.** The R1 verifier checks only the envelope signature. A member could upload ops under another device's peer ID, and history would credit that other device. R1 also creates peer IDs the reader cannot link to a device: the disk bridge picks a **random** bridge peer for forked merges (`pickBridgePeer` in [disk-bridge.ts](../../src/core/bridge/disk-bridge.ts)), and genesis ops use a peer derived from content, not from the device (`genesisPeerFor` in [genesis.ts](../../src/core/model/genesis.ts)).
3.  **There is no concept of a person and no way to revoke access.** Every device holds the same bucket key, and the bucket is plaintext, so that key alone reads every note. Taking one device or one person out means creating a new key by hand in the provider console and re-linking every remaining device.
4.  **A new device trusts any manifest.** A buggy or dishonest compaction can leave out changes or add changes credited to someone else. Devices that already hold the note are not affected, but a newly linked device would load the bad snapshot and never notice.
5.  **The bucket only grows.** R1 never deletes. Update files and superseded snapshots pile up: roughly 20–90 MB per device per 6 months plus snapshots.
6.  **Problems stay invisible.** Invalid batches are only logged and shown as rate-limited notices (R1 §10). There is no persistent list of rejected batches, no check that two devices holding the same version of a note also hold the same text, and no warning before the configured storage quota is approached.

**Proposed solution (R2):** Add the signed member log, the vault secret with bucket encryption, Loro peer IDs bound to devices, quarantine, and async invites (M4). Add authors in history and one-action removal with secret rotation (M5). Make compaction owner-only so new devices start from trusted snapshots (M6). Add owner-only deletion of covered, old objects (M7). Build and test every rule in the existing simulation harness before any code that deletes from the bucket ships.

## Goals

R2 goals continue R1's numbering (R1 owns G1–G9; R2 keeps G1–G6 and G8–G9 passing, while D17 supersedes G7).

*   **G10: Only members' edits are applied.** A batch is applied only if (a) its signer is in the member log with an `add` (or `genesis`) and no `remove` whose effective cutoff (removal cutoff or adopted cutoff, §4) is below the batch's `seq`, and (b) every Loro peer ID in each part belongs to that signer: its main peer, a bridge peer derived from its key (`1 <= k <= 4096`), or a valid single-change note genesis peer matching `genesisPeerFor(docId, text)`. Anything else goes to quarantine, is listed in the Sync tab, and is re-checked automatically when the member log or adopted cutoffs change. Harness exit: forged signers, borrowed peer IDs, and replayed batches from removed devices are never applied, and legitimate batches from a device whose `add` arrives late are applied once it arrives.
*   **G11: Invite a person without both being online.** An owner creates an invite (QR or link) that expires after 24 hours and can be used once. The invitee's device posts a signed join request to the bucket. An owner device approves it the next time it is online, after showing the device's key fingerprint. While waiting, the invitee can edit locally. Those edits stay quietly in the outbox and upload once the verified approval lands.
*   **G12: Link another device of your own.** Linking reuses the invite flow, marked "same person". If the linking device belongs to an owner, it approves the new device itself. If it belongs to an editor, an owner approves.
*   **G13: History shows authors, and revert syncs.** Every history session shows the person's display name and device name (`displayName (deviceName)`), resolved from the member log via Loro peer IDs (main peer table plus lazily derived bridge peers). Genesis ops show as `"Initial content"`. Edits picked up from disk keep the `"external edit"` tag. Revert and "restore deleted note" are new forward changes that sync to every member.
*   **G14: Removal on every provider with one confirmed action.** An owner removes a device or a whole person in one confirmed action. The plugin writes a signed `remove` with a cutoff, then a new vault-secret epoch sealed only to the remaining active devices (and the recovery key). Removing one lost phone does not affect the person's other devices. Remaining members take no action. Afterwards the removed devices cannot decrypt anything written under the new epoch, and every member quarantines their batches above the effective cutoff (§4). No provider key API is used.
*   **G15: New devices start only from owner snapshots.** Only owner devices compact, and they build snapshots only from member-checked batches and earlier owner snapshots. Every device loads snapshots only from owner-signed manifests and verifies both snapshot hash and owner signature. Harness exit: a snapshot written by a non-owner (forged, incomplete, or pre-squatted) is never loaded.
*   **G16: Covered storage is reclaimed without losing data.** Only owner devices delete, weekly by default. An update file from a member is deleted only when the vault-wide owner watermark (`globalCovered[d]`) covers it, it is older than the grace period (default 6 months, configurable), and it is at least 24 hours old. Unreferenced snapshots, superseded manifests, non-owner snapshot files, expired join requests, and post-cutoff/non-member junk batches past the grace period are deleted under the same 24-hour floor. Attachments (`blobs/`) are not deleted in R2. Every run writes a signed, O(1)-size `gc-log` entry. "Check bucket" inspects the configured bucket versioning and lifecycle rule (`≥ 30 days`), and storage usage is shown. Harness exit: no data loss under concurrent compaction, crashes, slow devices, and cleanup running on two owner devices at once.
*   **G17: Bucket contents are encrypted, and the shared credential cannot purge historical versions.** Every vault payload (`batch`, `snapshot`, `manifest`, `member`, `invite`, `gc-log`) and every blob is encrypted with the data key derived from the vault secret (D16), and `join-requests/*/request` encrypts `deviceName` under a per-invite key, so the shared bucket credential alone reveals no note text, file names, member names, or device names (only ciphertext and storage metadata). The shared credential has no permission to delete specific file versions, relying on provider bucket versioning plus a ≥ 30-day lifecycle window to prevent permanent destruction by a compromised client. A missing update file above `globalCovered[d]` or an overwritten file whose signature fails on re-download is flagged, and an owner can restore it from the hidden versions.
*   **G18: Silent problems become visible.** The Sync tab lists quarantined batches with the reason. A divergence check compares a note's text hash with the owner manifest entry whenever the local version vector equals that entry's version vector, and shows a warning on mismatch. Bucket storage usage is shown, with a warning at 75% of the configured quota.
*   **G19: Ready to publish.** R2 ships with onboarding for owners and invitees and refreshed documentation. There is no migration code: vaults made with unpublished R1 development builds are recreated (D24).

## Non-Goals

*   **Live sync, presence, cursors, and seconds-level latency.** R3 (M8). R2 keeps R1's ~2-minute target.
*   **Doorbell (push wakeup signaling) and orphan rescue (recovering unlinked local edits after prolonged offline periods).** R3 (M9).
*   **Encrypted readable mirror, hidden object names and sizes, and DTLS fingerprint binding (binding WebRTC peer transport keys to device keys).** Phase 2. (Bucket encryption and data epoch keys moved into R2, D16.)
*   **Migrating R1 development vaults, settings, envelopes, or QR codes.** R1 was never published (R1 D3, brief decision 12).
*   **Changing a person's role or names after they are added.** Remove and re-invite instead. No `set-role` or `set-profile` ops.
*   **Rotating the recovery key.** Future Improvements.
*   **Per-folder permissions.** Never in this series. Roles are vault-wide: owner or editor.
*   **Separate identities for agents.** Agents editing files on a device are shown under that device, with the `"external edit"` tag (brief decision 22). Dedicated agent identities arrive with the headless runner (a future standalone CLI/background sync client).
*   **Taking back data a removed member already has.** Removal stops decryption of future epochs and quarantines later edits; already-synced copies remain on the removed device.
*   **Trimming history, or deleting attachments.** Snapshots keep full history, and `blobs/` is never deleted in R2. Both come with opt-in history trimming (shallow snapshots) in a later release.
*   **Provider key APIs** (for example B2 `b2_create_key`). R2 never creates, scopes, or deletes bucket keys. Replacing the shared credential after a hostile removal is a rare manual step using the Re-link QR (§10).
*   **A hosted service of any kind.** Never.

## Open Questions

Both external spikes run at the start of M4 and are recorded in `docs/designs/serverless-sync-r2-spike.md` (Detailed Implementation Plan, item 2). All internal wire layouts, schemas, and module interfaces are pinned directly in this document.

*   **Shared credential on real providers.** Confirm on B2 that a key with `listFiles, readFiles, writeFiles, readBuckets` and **no** `deleteFiles` can (a) read bucket versioning and lifecycle configuration (`GetBucketVersioning`, `GetBucketLifecycleConfiguration`), (b) hide files through S3 `DeleteObjects` on a versioned bucket (cleanup, §9), and (c) let the lifecycle rule purge the hidden versions. Record which other providers (Cloudflare R2, MinIO) support versioning, so "Check bucket" can warn where hidden versions do not exist.
*   **Loro API.** Confirm `decodeImportBlobMeta` on `loro-crdt@^1.21.1` lists the peers present in an update without importing it (peer checks, §4). Fallback: import into a throwaway doc and read `version()`.

## Key Decisions

R2 decisions continue R1's numbering (R1 owns D1–D12). These decisions **supersede**: brief frozen decision **R step 2** (bucket-key deletion through B2's key API), brief decision **7** (bucket encryption only in Phase 2), brief decision **10** (compacting device writes the mirror), brief decision **11** and frozen decision **G′** (any device compacts; owners countersign), and **R1 G7/D11** (plaintext `mirror/`). They apply brief decision **12** (clean break) to R1 development vaults.

| # | Decision |
|---|---|
| D13 | Scope of this doc is R2 (M4–M7). R3 has its own doc. |
| D14 | **One shared bucket credential per vault, and no provider key API.** The credential can list, read, write, and read bucket metadata (`readBuckets` on B2), but cannot delete specific file versions. There are no per-person or per-device keys and no key-admin credential. Removal is cryptographic (D16) plus the member-log cutoff (§4). A hostile removed member who still holds the credential can hide, overwrite, or add junk files. Hidden/overwritten files above `globalCovered[d]` are detected (D20), damage is bounded by versioning and the provider's spending caps, and further abuse is stopped by manually creating a new bucket key in the provider console and distributing a Re-link QR (§10). |
| D15 | **The invite QR carries the shared bucket credential, pinned `genesisHash`, and a one-time Ed25519 invite token `T` plus `requestKey`.** Vault payloads and join-request `deviceName` are encrypted, so the QR alone exposes only ciphertext and storage metadata. The key ring is sealed to the new device only after an owner approves. Linking your own device uses the same flow. |
| D16 | **The vault secret, its epochs, and bucket encryption are in R2.** Each epoch has a 32-byte random secret. Owners seal the **key ring** (the secrets of every epoch so far) to each active member device and the recovery key at `keys/secret/<epoch>/<recipient>`. One derivation, `dataKey = HKDF-SHA256(secret, salt = vaultId, info = "op2p-data" ‖ u32be(epoch), len = 32)`, encrypts data-key envelope payloads and blobs with XChaCha20-Poly1305. Remove creates a new epoch. R3 derives its signaling keys from the same secret. |
| D17 | **`mirror/` is no longer written** (supersedes R1 G7/D11 and brief decision 10). A plaintext mirror would undo bucket encryption. Because R1 dev vaults are recreated (D24), R2 deletes R1's mirror-writing code rather than adding `mirror/` GC rules. Recovery without your devices uses the recovery key (§11). An encrypted mirror readable by standard tools stays in Phase 2 (Alternative AB). |
| D18 | **Bridge peers come from the device key and a small counter**: `bridgePeer(publicKey, k)` (`1 <= k <= 4096`) for the smallest unused `k`, with the `k` values declared in the batch header. **Genesis peers are verified as single-change note inserts matching `genesisPeerFor(docId, text)`**, and history detects them inside `HistoryService` and displays `"Initial content"`. There are no random nonces and no `peerOwners` tables. |
| D19 | **Optional recovery key in R2.** Offered at vault creation, recommended, and skippable. It is not rotated in R2. |
| D20 | **Hidden or overwritten files are detected and shown. Restore is manual** in the provider console. |
| D21 | **Only owner devices compact.** An owner builds snapshots only from accepted batches and earlier owner snapshots, keying `snapshots/docs/<docId>/<hash>` by `sha256(encryptedWireBytes)`. Its signed manifest is the verified manifest — no countersigning, no `snapshots/verified/`, and no rebuild comparison. New devices start from the newest owner manifests plus the tail since then; with none, they replay from the first batch. |
| D22 | **Every device loads snapshots only from owner-signed manifests**, including existing devices opening an unfetched note, and verifies both wire hash and owner signature on every snapshot read. Non-owner manifests are ignored and deleted by cleanup. |
| D23 | Bucket credentials (`accessKeyId`, `secretAccessKey`), device private keys, and cached key rings live in `app.saveLocalStorage` (per device via `LocalSecureStore`), never in `data.json`, so copying the vault folder does not copy secrets. Non-secret bucket address fields (`s3Endpoint`, `s3Region`, `s3BucketName`) remain in `data.json`. |
| D24 | **Clean break from R1 development builds.** R2 redefines R1's formats in place: envelopes stay `formatVersion: 1`, `minReaderVersion: 1`, with an explicit discriminated `encryption: 'data-key' | 'sealed' | 'none'` mode; the settings schema and link QR (`v: 1`, with `type: 'invite' | 'relink'`) change without a version bump. No migration, dual-format parsing, or R1 device approval. R1 development vaults are recreated. |

## Critical User Journeys (CUJs)

R2 CUJs continue R1's numbering (R1 owns CUJ 1–7).

### CUJ 8: Create a vault with members

*   **Given:** A desktop with the plugin, an empty B2 bucket with versioning and a lifecycle rule (`≥ 30 days`), and a bucket key with `listFiles, readFiles, writeFiles, readBuckets` and no `deleteFiles`.
*   **When:** The user opens Settings → P2P Sync, enters the bucket address and credential, enters a display name, and clicks "Create vault".
*   **Then:** "Check bucket" runs against a transient S3 client. The plugin generates `vaultId`, persists the credential to `SecureStore`, writes `vault.json`, offers a recovery key (shown once; the user types its checksum group to confirm, or skips), creates vault-secret epoch 1, seals the key ring to this device and the recovery key, writes the genesis member-log entry with this device as owner, and pins `genesisHash` locally. Every vault object it writes from then on is encrypted. The user's phone joins through "Add device" (CUJ 9 flow, approved on the desktop immediately).

### CUJ 9: Invite a collaborator who joins while the owner is offline

*   **Given:** CUJ 8 is done. Bob has Obsidian and the plugin installed with an empty vault folder.
*   **When:** The owner clicks "Invite person", enters "Bob" and role `editor`, and sends Bob the QR. The owner closes Obsidian. Bob scans the QR the next morning, creates a note, and waits.
*   **Then:** Bob's device pins `genesisHash` from the QR, posts a signed join request (with encrypted `deviceName`), and shows `"Waiting for an owner to approve. Your key fingerprint: 3F7A-…"`. Bob's new note stays quietly in his outbox (poller and uploader stay paused until approval). When the owner next opens Obsidian, a modal shows `"Bob's iPhone wants to join as editor. Fingerprint 3F7A-…"`. The owner approves. Within about 2 minutes Bob's device verifies the grant signer and its own `add` entry against `genesisHash`, opens the key ring, downloads the file tree, and uploads his note, which every member applies.

### CUJ 10: See who changed a note and revert

*   **Given:** The owner and Bob have both edited `Plan.md`.
*   **When:** The owner opens History for `Plan.md` and restores the version from before Bob's last session.
*   **Then:** Each session shows the person's name and device (`"Bob (iPhone)"`) with a color keyed on `personId`. Initial note creation shows as `"Initial content"`. The restore appears as a new session by the owner, and Bob's copy shows the restored text within about 2 minutes.

### CUJ 11: Remove a collaborator

*   **Given:** Bob is an editor with one device.
*   **When:** The owner clicks "Remove Bob" and confirms.
*   **Then:** The plugin lists Bob's update prefix to fix the cutoff, writes a signed `remove`, seals a new vault-secret epoch to every remaining active device (and the recovery key), writes `secret-epoch` encrypted under the new epoch, and uploads a heartbeat batch. Members read the change within one poll. Bob's plugin reads the `remove` (encrypted under the old epoch) when it next sees a member's batch or restarts, shows `"You were removed from this vault"`, and halts all sync activity. Even a modified build that keeps going cannot decrypt anything written under the new epoch, and every other member quarantines Bob's batches above the effective cutoff (§4). No other member does anything.

### CUJ 12: A bad snapshot is never used

*   **Given:** Bob's device runs a modified build that writes a manifest whose snapshot of `Budget.md` is missing a paragraph.
*   **When:** A new laptop is linked.
*   **Then:** The laptop ignores Bob's manifest because Bob is not an owner, and starts from the owner's newest manifest plus the tail. It gets the full paragraph. The Sync tab shows ``Ignored snapshot files from `Bob's iPhone` (not an owner)``, and the next weekly cleanup deletes them.

### CUJ 13: Storage is reclaimed

*   **Given:** A vault in daily use for 7 months, with a lifecycle rule that purges hidden versions after 30 days.
*   **When:** The owner's desktop runs its weekly cleanup (no other owner device has run one in the last 7 days).
*   **Then:** The plugin writes an O(1)-size signed `gc-log` entry summarizing counts and total usage, then deletes active-member update files covered by the vault-wide owner watermark (`globalCovered[d]`) and older than 6 months, plus superseded snapshots and manifests, non-owner snapshot files, expired join requests, and post-cutoff/non-member junk older than 6 months (all subject to the 24-hour floor). The Sync tab shows bucket usage (for example `"1.2 GB of 10 GB"`). After the lifecycle period, B2 shows the space as freed.

## Technical Plan (Architecture)

### 1. What R2 adds to R1 (and R1 baseline terms)

R2 keeps R1's core split (`src/core` has no `obsidian` imports) and its S3 bucket protocol. To keep this document self-contained, here are the R1 terms that R2 extends:

*   **Vault doc & note docs:** Every vault has one Loro CRDT **vault doc** (`VAULT_DOC_ID = 'vault'`) storing the folder/file tree and attachment metadata registry (no markdown text), plus one Loro CRDT **note doc** per markdown file (storing its `text` container).
*   **Fetched vs. unfetched docs:** New devices download only the vault doc on startup (lazy sync); individual note docs are downloaded on demand when opened (fetched) and remain unfetched placeholders otherwise.
*   **Batches, parts, and `docBatches`:** Devices bundle pending Loro updates into signed **batches** (`updates/<deviceId>/<seq>`). Each batch payload is sliced into **parts** (`header.parts`), one per updated doc. Each device keeps a local inverted index (`docBatches`) mapping `docId → [{ deviceId, seq }]` so on-demand fetch and compaction can find which batches touch a given doc without downloading every batch.
*   **Manifests and `covered`:** Compaction exports full Loro snapshots (`snapshots/docs/<docId>/<hash>`) and publishes a cumulative **manifest** (`snapshots/manifest/<deviceId>/<n>`) mapping each `docId` to its snapshot hash, Loro version vector (`vv`), and per-device `covered[d]` sequence vector. Merging multiple manifests takes the dominating entry (or keeps concurrent entries) and the per-device minimum for `covered`.
*   **Disk bridge, forked merges, bridge peers, and genesis ops:** The **disk bridge** ([disk-bridge.ts](../../src/core/bridge/disk-bridge.ts)) reconciles edits written directly to disk (by Obsidian or external tools) into Loro. When a file on disk diverges from the current CRDT state, the bridge forks the doc at the last-synced version (**forked merge**) using a temporary **bridge peer** distinct from the device's main peer so concurrent edits merge cleanly. When a new markdown file is first ingested, [genesis.ts](../../src/core/model/genesis.ts) creates a deterministic initial insert (**genesis op**) with `timestamp = 0` under a content-derived peer `genesisPeerFor(docId, text)` so two devices creating the same file offline with identical content deduplicate cleanly (rule A2).

R2 adds one core subdirectory, `src/core/members/`, with three modules behind a single `core.members` facade, plus changes to `sync/` and `history/`.

```mermaid
flowchart TB
    subgraph Core["Core (src/core)"]
        LOG["members/log: entries, causal fold, member state"]
        CRY["members/crypto: seal, key ring, dataKey, bridge peers"]
        SVC["members/service: setup, invites, removal, recovery"]
        V["sync/verifier: signature, membership, decrypt, peers"]
        Q["sync/quarantine"]
        P["sync/poller (R1, activeDevices + gap check)"]
        CMP["sync/compactor (owner only)"]
        GC["sync/gc (owner only)"]
        H["history: genesis detect + resolveAuthor"]
    end
    subgraph Adapters["Adapters and shell"]
        S3["S3 object store (+ delete, sizes, dates, lifecycle days)"]
        BOOT["bootstrapper: SecureStore credentials + Svelte bridge"]
        UI["Members settings, modals, Sync tab warnings"]
    end
    SVC --> LOG
    SVC --> CRY
    LOG --> V
    CRY --> V
    P --> V
    V -- "accepted" --> P
    V -- "rejected" --> Q
    LOG --> Q
    LOG --> H
    CRY --> CMP
    CMP --> GC
    GC --> S3
    P --> S3
    BOOT --> S3
    SVC --> UI
    Q --> UI
```

**Reading the member log on demand.** A device reads new member-log entries (listing `members/log/` without `startAfter` and downloading only keys whose hash is absent from `LocalStore('meta', 'memberLog')`) only: (a) on launch, resume, and "Sync now"; (b) when a verified batch's `memberHeads` names an entry it does not have; (c) when a verified batch or member-log entry is encrypted under an epoch it has no secret for (calling `fetchLatestKeyRing()` before decrypting). Cases (b) and (c) trigger at most one read per poll. An owner uploads a **heartbeat batch** (no parts, current `memberHeads`) right after every member-log append, so every polling member learns of an `add`, `remove`, or `secret-epoch` within one poll. There is no idle member-log polling. Convergence does not depend on how fast members notice a removal (adoption, §4).

**Polling strictly active members (brief decision 21).** `Poller` lists `updates/<deviceId>/` only for devices in `MemberState.activeDevices` (plus any removed device where `contiguousAcceptedSeq[d] < effectiveCutoff[d]`). R1's 15-minute `updates/` prefix discovery is removed, preventing removed or rogue prefixes from consuming B2 Class C quota or flooding Quarantine.

**Order inside a poll:** (1) on launch, resume, or "Sync now", read the member log (calling `fetchLatestKeyRing()` if any entry uses an unknown epoch); owner devices also list `join-requests/` then and every 15 minutes in the foreground; (2) list and download new batches for active prefixes; (3) verify each batch's Ed25519 signature first; if its `memberHeads` or `epoch` is unknown, run the once-per-poll member-log / key-ring read before continuing §4 checks; (4) check membership (with `effectiveCutoff`), decrypt, verify `header.parts` bounds and peer proofs, and check for sequence gaps (§9); (5) if `MemberState` or `adoptedCutoffs` changed, emit an adoption heartbeat if needed (§4) and run `quarantine.recheck`; (6) import accepted batches (R1 rules) and run the divergence check (§13); (7) on owner devices, compact when due (§8); (8) on owner devices, run cleanup when due (§9).

### 2. Bucket layout additions

```text
<vaultId>/
  members/log/<seq>-<hash16>                        signed member-log entry (data-key; never deleted)
  join-requests/<inviteId>/invite                   owner-signed invite record (data-key)
  join-requests/<inviteId>/request                  invitee-signed join request (encryption: 'none'; deviceName encrypted under requestKey)
  join-requests/<inviteId>/grant/<ownerDeviceId>    owner-signed key ring sealed to the invitee device (encryption: 'sealed')
  keys/secret/<epoch>/<deviceId|recovery>           owner-signed key ring (epochs 1..epoch) sealed to one recipient (encryption: 'sealed')
  gc-log/<timeMs13>-<ownerDeviceId>                 owner-signed O(1) cleanup summary (data-key; never deleted)
```

R1 prefixes (`updates/`, `snapshots/docs/`, `snapshots/manifest/`, `blobs/`, `vault.json`) are unchanged, except that only owner devices write `snapshots/` (D21) and `snapshots/docs/<docId>/<hash>` is keyed by `sha256(encryptedWireBytes)`. R2 does not write `mirror/` (D17). All objects use R1's signed envelope format with an explicit discriminated `encryption` mode (§6). `<seq>` and `<epoch>` are zero-padded to 12 digits and `<timeMs13>` to 13 digits, so keys sort lexicographically (readers still parse them numerically). `<hash16>` is the first 16 lowercase Base32 characters of the entry's SHA-256.

### 3. Member log (G10, G11, G12, G14)

The member log sits **outside the CRDT**. Who may write must not be something any writer can change.

**Entry** (envelope `kind: 'member'`, `encryption: 'data-key'`, signed by an owner device or the recovery key):

```text
MemberEntry = {
  seq: number,                 // 1 + max seq of parents (genesis = 0)
  parents: string[],           // sha256 hex of each parent entry's full envelope bytes ([] for genesis)
  nonce: Uint8Array(16),       // makes every entry unique, so a re-add after a remove is a new entry
  op:
    | { type: 'genesis', vaultId, person: Person, device: Device, recoveryPublicKey?: Uint8Array }
    | { type: 'add', person: Person, device: Device }
    | { type: 'remove', target: { deviceId } | { personId }, cutoffs: Record<deviceId, number> }
    | { type: 'secret-epoch', epoch: number, recipients: deviceId[] }                      // §6, §10
}
Person = { personId /* 16 random bytes, lowercase Base32 */, displayName, role: 'owner' | 'editor' }
Device = { deviceId, publicKey, deviceName }
```

**Trust anchor (`genesisHash`).** Every device pins the full 32-byte SHA-256 hash of the vault's `genesis` envelope (`genesisHash`) in `LocalStore('meta', 'genesisHash')` on vault creation or invite/re-link QR scan (it is also stored informatively in `vault.json`). Any `seq: 0` entry whose hash does not equal `genesisHash` is rejected. This prevents a removed member holding `secret[1]` from uploading a second `seq: 0` genesis entry naming themselves owner.

**Folding the state.** A device lists `members/log/` (without `startAfter`), downloads any entry whose hash is not yet in `LocalStore('meta', 'memberLog')`, verifies each envelope signature, decrypts (calling `fetchLatestKeyRing()` first if an entry's `epoch` is not yet cached), and checks that `parents` exist. Then:

1.  **Order.** Entries are processed in ascending `(seq, entry hash)`. Because `seq = 1 + max(parent seq)`, every entry comes after all of its ancestors.
2.  **Validity.** The unique `genesis` entry matching pinned `genesisHash` (with `parents: []` and signer equal to `op.device.deviceId`) establishes the initial owner and recovery key. Every other entry is valid only if its signer is an active owner (or the recovery key) in the state formed by folding **only the entry's ancestors** (its `parents`, transitively). That ancestor state is memoized per entry hash. A recovery-signed entry carries `header.publicKey = recoveryPublicKey` and `header.deviceId = deriveDeviceId(recoveryPublicKey)`, and is accepted only if `header.publicKey` equals the ancestor state's `recoveryPublicKey`. Invalid entries are ignored and reported as a warning.
3.  **Effects (`knownDevices` vs. `activeDevices`).** Valid entries are applied in rule 1 order:
    *   `knownDevices` holds every device ever added by `genesis` or `add` (used for historical batch verification and History attribution).
    *   A device is in `activeDevices` if it has a `genesis` or `add` that is neither followed by nor concurrent with a `remove` targeting it (or its `personId`).
    *   A later `add` whose ancestors include the `remove` (a deliberate re-add, with a new nonce) returns the device to `activeDevices` and clears its active `removed[deviceId]` cutoff (recording the excluded interval `(oldCutoff, reAddMinSeq]` only if needed; in practice re-added devices use a new `deviceId` or resume above their prior seq).
    *   `removed[deviceId] = { cutoff, removalEpoch }`, where `removalEpoch` is the `remove` entry's envelope `header.epoch`. A `remove` that targets a `personId` gives `cutoff = 0` to any device of that person missing from its `cutoffs`. When two concurrent `remove` entries target the same device, both fields take the `max`.
4.  **Concurrent owners.** Two owners appending at the same time create two entries with the same `seq`. Both are valid. The next entry lists both as `parents`, joining the branches. Two owners removing each other at the same time are both removed; if that leaves no owner, the recovery key (§11) restores access.
5.  **Secret epochs.** `genesis` implies epoch 1, sealed to the genesis device and the recovery key. Each `secret-epoch(n+1)` entry is encrypted under the **new** epoch `n+1` (safe because `keys/secret/<n+1>/*` is written before the entry). The current epoch is the highest `epoch` among valid `secret-epoch` entries; on a tie, the lowest entry hash wins. Whenever `!setEqual(currentEpoch.recipients, activeDevices)` — either because a removed device is in `recipients` (concurrent removals) or an active device is missing from `recipients` (concurrent `add` + `remove`) — `needsNewEpoch()` returns `true` and the first owner device to fold both entries creates epoch `n+1` for `activeDevices`. Writers always encrypt with the current epoch.

Result: `MemberState = { genesisHash: string; persons: ReadonlyMap<personId, Person>; knownDevices: ReadonlyMap<deviceId, Device & { personId }>; activeDevices: ReadonlySet<deviceId>; owners: ReadonlySet<deviceId>; removed: Readonly<Record<deviceId, { cutoff: number; removalEpoch: number }>>; recoveryPublicKey?: Uint8Array; epoch: { n: number; recipients: readonly deviceId[]; entryHash: string } }`.

**Rollback detection.** Each device keeps its own copy of every entry it has seen (`LocalStore('meta', 'memberLog')`). Entries never leave this local copy, even if they disappear from the bucket. Every batch header carries `memberHeads` (the hashes of the signer's newest entries). A reader that sees a head absent from the bucket after reading `members/log/` emits a `missing-member-log` warning (`"A member-log entry is missing from the bucket"`, D20).

**Writing.** Owner devices append with `put(members/log/<seq>-<hash16>, …, { ifNoneMatch: true })`, then upload a heartbeat batch (§1). Two owners picking the same `seq` write different keys because the hash differs.

### 4. Batch acceptance and peer proofs (G10, D18)

R1's verifier checks the envelope signature (`verifyEnvelope`, including `expectedVaultId` and `expectedDeviceId`). R2 also requires `header.seq` to equal the `seq` parsed from the object key (otherwise `bad-signature`), so a removed device cannot slip a high-numbered key past its cutoff with a low `header.seq`. R2 then adds four checks, in this order:

1.  **Unknown heads / epoch refresh (once per poll).** After the Ed25519 signature verifies, if `header.memberHeads` names an unknown entry or `header.epoch` is not in the cached key ring, trigger the once-per-poll `members/log/` (and `fetchLatestKeyRing()`) refresh before proceeding. `Poller` runs this refresh between `verifyEnvelope` and the synchronous `BatchVerifier.verify` call.
2.  **Membership.** The signer `deviceId` must be in `MemberState.knownDevices`. If not → quarantine with reason `unknown-device`. If `deviceId` is in `MemberState.removed`, compute `effectiveCutoff = max(removed[deviceId].cutoff, adoptedCutoffs[deviceId] ?? 0)`. If `seq > effectiveCutoff` → quarantine with reason `removed`. A batch above `removed[deviceId].cutoff` that is admitted only through `adoptedCutoffs` must also have `header.epoch <= removed[deviceId].removalEpoch`.
3.  **Decryption & part bounds.** Open the payload with `dataKey(header.epoch)` using the raw wire `headerBytes` slice as AEAD AAD (§6). If the key ring still lacks `header.epoch` → quarantine with reason `no-key`. If AEAD authentication fails → quarantine with reason `bad-signature`. After decryption, validate every `part.offset + part.length <= plaintext.length`.
4.  **Peer proofs.** Enforce `header.bridgeKs.length <= 64` and `1 <= k <= 4096` for every `k` in `bridgeKs`. For each part, read the set of peers that have ops in it (`decodeImportBlobMeta`, or a throwaway import as fallback). Each peer must be one of:
    *   the signer's **main peer**, `deriveMainPeer(publicKey)` ([device-identity.ts](../../src/core/sync/device-identity.ts), unchanged);
    *   a **bridge peer** `bridgePeer(publicKey, k) = u64(sha256("bridge" ‖ 0x00 ‖ publicKey ‖ 0x00 ‖ u32be(k)))` for a `k` declared in `header.bridgeKs`;
    *   a **genesis peer** (forbidden when `part.docId === VAULT_DOC_ID`): the part must start from an empty version and contain only that peer's ops. The reader imports it into a throwaway doc, verifies there is exactly one change with `deps.length === 0` and `timestamp === 0`, checks `Object.keys(throwaway.toJSON())` is strictly `['text']`, and checks `peer == genesisPeerFor(docId, throwaway.getText('text'))`.

    Any other peer or violation → quarantine with reason `foreign-peer`.

**Disk bridge change (R1 code).** `pickBridgePeer` receives `publicKey` through `DiskBridgeOptions`, picks the smallest `k` in `1..4096` whose `bridgePeer(publicKey, k)` is not already in the doc's version vector and does not equal `mainPeer`, and returns `{ peer, k }`. `k` travels through `NoteStore.importLocalFork` and `NoteLocalUpdate` into `outbox.append({ docId, bytes, bridgeK })`, and `Uploader` collects unique `bridgeK` values into `header.bridgeKs`. Because `Uploader.packBatch` already emits one `BatchPart` per `OutboxEntry`, genesis entries automatically remain their own parts without a separate `OutboxEntry.genesis` flag.

**Removal cutoff and integer adoption.** The owner lists the removed device's prefix and fixes `cutoffs[deviceId] = highest seq present` in the `remove` entry (§10). Because the removed device still holds the shared credential, it may upload a batch above the cutoff before it notices removal, and a slow member that has not yet folded `remove` may import that batch and build on it. Every device already tracks `contiguousAcceptedSeq[d]` (the contiguous accepted high-water mark per device, never advancing past quarantine or gaps). When a device folds a `remove` for `d` and sees `contiguousAcceptedSeq[d] > cutoffs[d]`, it immediately emits a zero-part heartbeat batch carrying `header.adopts: { [d]: contiguousAcceptedSeq[d] }`. Readers persist `LocalStore('meta', 'adoptedCutoffs')` (`max`-merged only from accepted batches whose signer is in `activeDevices`), compute `effectiveCutoff[d] = max(removed[d].cutoff, adoptedCutoffs[d] ?? 0)`, and trigger `quarantine.recheck` whenever `effectiveCutoff[d]` increases. Adopted batches must still carry `epoch <= removed[d].removalEpoch` and valid signatures from `d`.

### 5. Quarantine (G10, G18)

`LocalStore('meta', 'quarantine')`: `Array<{ key, deviceId, seq, reason: 'unknown-device' | 'removed' | 'foreign-peer' | 'bad-signature' | 'no-key', firstSeenAt }>`.

*   Only the key and reason are stored. The payload is downloaded again on retry, because the batch is still in the bucket.
*   The poller moves its `startAfter` listing cursor past quarantined batches so listing stays cheap, while holding `contiguousAcceptedSeq[d]` below the lowest quarantined `seq` so compaction and GC never skip or delete quarantined batches.
*   The quarantine is re-checked whenever `MemberState` or `adoptedCutoffs` changes, and from the "Retry" button in the Sync tab.
*   A batch accepted on re-check is imported, advancing `contiguousAcceptedSeq[d]`. Later batches from the same device that Loro held as pending then apply too.
*   The Sync tab lists entries as `"Held back: 3 changes from device 7KQ2… (not a member yet)"`.

### 6. Vault secret, key ring, and encryption (G14, G17, D16)

*   **Secret and key ring.** Each epoch `n` has `secret[n]`: 32 random bytes. `KeyRing = { vaultId, secrets: Array<{ epoch: number, secret: Uint8Array }> }` (MessagePack-encoded) holds every epoch from 1 to `n`. An owner seals it with `seal()` (§7, `purpose = "key-ring"`) to each active device at `keys/secret/<n>/<deviceId>` and, if a recovery key exists, at `keys/secret/<n>/recovery` (`recipientId = "recovery"`).
*   **Unified key-ring fetch (`fetchLatestKeyRing`).** Whenever a device needs an epoch it does not have cached (on join, on `no-key`, or during owner recovery), it lists `keys/secret/` with `delimiter: '/'`, picks the highest epoch directory that contains its target object (`<myDeviceId>` or `recovery`), verifies the envelope signature, opens the sealed key ring, and returns it with the signer's device ID. The caller caches it in `SecureStore` under `'key-ring'` only after confirming that signer is an owner in the folded member log (during recovery, after folding `members/log/` with the opened ring). Because every ring holds epochs `1..n` and GC only deletes superseded epochs, a device offline across multiple rotations always recovers in one `fetchLatestKeyRing()` call.
*   **The one derivation.** `dataKey(n) = HKDF-SHA256(ikm = secret[n], salt = utf8(vaultId), info = "op2p-data" ‖ u32be(n), len = 32)`. This is the only symmetric data key R2 derives. R3 adds its signaling and doorbell derivations from the same secret.
*   **Discriminated envelope encryption (`envelope.ts`).** Every bucket object uses the single signed R1 envelope format (`formatVersion: 1`, `minReaderVersion: 1`) with an explicit `encryption` field and strict `(kind, encryption)` allowlist:
    *   `encryption: 'data-key'` (with required `epoch: number`): required for `batch`, `snapshot`, `manifest`, `member`, `invite`, and `gc-log`. Payload is `nonce(24) ‖ XChaCha20-Poly1305(dataKey(epoch), nonce, plaintext, aad = rawHeaderBytes)`, where `rawHeaderBytes` is the exact header byte slice from the wire (`bytes.subarray(HEADER_PREFIX_LEN, payloadStart)`), never re-encoded MessagePack.
    *   `encryption: 'sealed'` (no `epoch`): required for `grant` and `sealed-key`. Payload is the `seal()` output (§7).
    *   `encryption: 'none'` (no `epoch`): permitted **only** for `join-request` (its `deviceName` field is still encrypted under `requestKey`, §7).
    *   The Ed25519 signature always covers `magic..payload`, so `verifyEnvelope` verifies signatures and `(kind, encryption)` before decryption.
*   **Blobs.** `blobs/<sha256(plaintext)>` stores `u32be(epoch) ‖ nonce(24) ‖ XChaCha20-Poly1305(dataKey(epoch), nonce, plaintext, aad = utf8(objectKey))`. Readers decrypt inside `ContentFetcher.fetchBlob` (the sole blob-read path) and verify `sha256(plaintext)` against the key. Names stay plaintext hashes until Phase 2 (Alternative AC).
*   **What a holder of only the bucket credential still sees:** object names (device IDs, doc IDs, blob hashes), sizes, timing, and plaintext envelope headers (device ID, public key, `seq`, epoch, part offsets). No note text, file names, member names, device names, or attachment contents.
*   **Writing.** Writers encrypt with the current epoch (§3 rule 5). Rotation never re-encrypts old objects. Newly compacted snapshots for changed docs use the current epoch; unchanged docs keep their earlier-epoch snapshots.

### 7. Invites, joining, and linking (G11, G12, D15)

**Sealing primitive** (`src/core/members/crypto.ts`). `seal(recipientEd25519Pub, plaintext, aad)`: convert recipient key to X25519 (`@noble/curves` `ed25519.utils.toMontgomery`), generate an ephemeral X25519 key pair, compute `shared = x25519(ephemeralPriv, recipientX25519Pub)`, derive `key = HKDF-SHA256(ikm = shared, salt = ephemeralPub ‖ recipientX25519Pub, info = "op2p-seal-v1", len = 32)`, generate random 24-byte `nonce`, and output `ephemeralPub(32) ‖ nonce(24) ‖ XChaCha20-Poly1305(key, nonce, plaintext, aad)`. `aad = utf8(vaultId) ‖ 0x00 ‖ utf8(recipientId) ‖ 0x00 ‖ utf8(purpose)` (`recipientId` is `deviceId` or `"recovery"`; `purpose` is `"key-ring"` or `"grant"`). `open(myX25519Priv, sealed, aad)` derives `recipientX25519Pub = x25519.getPublicKey(myX25519Priv)` for the HKDF salt and reverses it using the device's X25519 private key exposed by [device-identity.ts](../../src/core/sync/device-identity.ts) (or the recovery key's X25519 private key).

**Invite (owner device):**

1.  Generate `inviteId` (16 random bytes, 26-char lowercase Base32), a 32-byte Ed25519 invite seed `T` (`tokenPublicKey = ed25519.getPublicKey(T)`), and a 32-byte `requestKey` (to encrypt the invitee's `deviceName`).
2.  Write `join-requests/<inviteId>/invite` (`kind: 'invite'`, `encryption: 'data-key'`): `{ personId (new, or existing for "add device"), displayName, role, expiresAt, tokenPublicKey, requestKey }`.
3.  Show the QR (`v: 1`, `type: 'invite'`, MessagePack + base64url): `{ v: 1, type: 'invite', vaultId, genesisHash, s3Endpoint, s3Region, s3BucketName, accessKeyId, secretAccessKey, inviteId, token: T, requestKey, expiresAt }`. Without the key ring, the shared credential exposes only ciphertext and metadata.

**Join (invitee device):**

1.  Create the device key ([device-identity.ts](../../src/core/sync/device-identity.ts)), pin `genesisHash` in `LocalStore('meta', 'genesisHash')`, store S3 address in settings and `{ accessKeyId, secretAccessKey }` in `SecureStore` under `bucket-credential`, persist pending-join metadata in `LocalStore('meta', 'pendingJoin')`, and check `expiresAt` from the QR.
2.  Write `join-requests/<inviteId>/request` (`kind: 'join-request'`, `encryption: 'none'`, create-only): `{ deviceId, publicKey, encryptedDeviceName: nonce(24) ‖ XChaCha20-Poly1305(requestKey, nonce, utf8(deviceName), aad = utf8(inviteId)), proof: ed25519.sign(publicKey ‖ utf8(inviteId), T) }`. A second request for the same invite fails with `412`, making the invite single-use for honest clients.
3.  Show `"Waiting for an owner to approve. Your key fingerprint: XXXX-XXXX-XXXX"` (first 12 Base32 characters of `deviceId`, grouped 4-4-4). Poller, uploader, and compactor stay paused; local edits queue quietly in the outbox.
4.  Poll `list(join-requests/<inviteId>/grant/)` every 60 s in the foreground, stopping automatically once `expiresAt` passes (showing `"Invite expired — ask an owner for a new code"`). When a grant appears under `grant/<ownerDeviceId>`: open it with `open()`, read `members/log/` anchored at pinned `genesisHash` using the opened key ring, verify that `<ownerDeviceId>` is an active owner in `MemberState` and this device has a valid `add`, cache the key ring in `SecureStore`, clear `pendingJoin`, run R1 catch-up, and start syncing (which uploads the outbox encrypted under the current epoch).

**Approval (any owner device):** owner devices list `join-requests/` on launch, resume, "Sync now", and every 15 minutes in the foreground. For each request that is not in local `dismissedInvites`, has no existing `grant/<anyOwner>`, has a valid `ed25519.verify(proof, publicKey ‖ utf8(inviteId), invite.tokenPublicKey)`, and has an unexpired `invite`, the owner decrypts `encryptedDeviceName` with `invite.requestKey` and shows a modal: `"Bob's iPhone wants to join as editor. Fingerprint 3F7A-…. Compare it with the screen of the new device."` On **Approve**:

1.  Append the member-log `add` (using `invite.displayName` and decrypted `deviceName`) and upload a heartbeat batch (§1).
2.  Write `join-requests/<inviteId>/grant/<myOwnerDeviceId>` (`kind: 'grant'`, `encryption: 'sealed'`): the current key ring sealed to the new device (`purpose = "grant"`). Keying grants per owner prevents a removed member from squatting on the grant key and blocking approval.

**On Reject:** record `inviteId` in `LocalStore('meta', 'dismissedInvites')` (pruned after 24 h) and write nothing to the bucket. The invite expires and cleanup deletes the request files after 7 days.

**Linking your own device** uses the same flow with ``"Add device for `<person>`"``. On an owner device, the owner approves their own request immediately. An editor asks an owner to create the invite (D15).

**Re-link code.** Members shows **any active member** a QR (`v: 1`, `type: 'relink'`): `{ v: 1, type: 'relink', vaultId, genesisHash, s3Endpoint, s3Region, s3BucketName, accessKeyId, secretAccessKey }`. Scanning it on an existing member device checks `genesisHash` against the pinned value (if any), replaces that device's stored S3 settings and `SecureStore` credential, and calls `plugin.reinitializeSync()`. It is used after manual credential replacement (§10) or during owner recovery (§11).

### 8. Owner compaction (G15, D21, D22)

**Who and when.** Only owner devices compact, on R1's compaction cadence, in the foreground, on Wi-Fi or desktop (`PlatformEnv.isWifiOrDesktop()`). Non-owner devices never write `snapshots/`.

**What.** Driven by the current merged `ownerView` (not only "this owner's previous manifest", avoiding redundant rebuilds when a second owner comes online):

*   For every fetched doc that changed since `ownerView` (and has no pending outbox), export the snapshot from the local doc (which holds only §4-accepted batches).
*   For every unfetched doc with `docBatches` entries above `ownerView.get(docId)?.covered[d] ?? 0` (excluding docs with pending outbox), load its snapshot from `ownerView` (or an empty doc), import the accepted batches touching it into a throwaway doc, export the snapshot, and evict the doc. One doc is in memory at a time.
*   For every unchanged doc in `ownerView`, advance its `covered[d]` directly from `docBatches` up to this owner's `contiguousAcceptedSeq[d]`.

The owner encrypts each new snapshot under the current epoch, keys it at `snapshots/docs/<docId>/<sha256(encryptedWireBytes)>` (preventing non-owner pre-squatting on predictable plaintext hashes), and writes an encrypted, owner-signed manifest (`snapshots/manifest/<ownerDeviceId>/<n>`). Manifest entries gain `textHash` (SHA-256 hex of note text; omitted for the vault doc), preserved through `mergeManifests` and `buildCumulativeManifest`.

**Why no countersigning.** The owner built the manifest only from batches it accepted and from earlier owner snapshots, so its signature is the verification. Non-owner snapshots are ignored and deleted by cleanup.

**Reading (every device, D22).** R1's `loadMergedManifest` ([compactor.ts](../../src/core/sync/compactor.ts)) gains `allowedSigners = memberState.owners`: it keeps the newest manifest per owner device and merges them with R1's rules (dominating entry wins; concurrent entries keep both snapshots; `covered` is the per-device minimum). Manifests from non-owners are ignored and reported once to `warnings$` (``Ignored snapshot files from `<device>` (not an owner)``). On every snapshot read, readers verify both `sha256(wireBytes) === manifestEntry.snapshot` and that the snapshot envelope signer is in `memberState.owners`. `catchUpVault` starts indexing from `globalCovered[d]` (§9) so `docBatches` never misses lagging notes. A vault with no owner manifest yet replays from `seq` 1.

**Mobile-only owner.** Compaction waits for Wi-Fi and the foreground, and tails grow meanwhile. The Sync tab shows `"Last owner snapshot: 3 days ago"`.

### 9. Owner cleanup (G16, G17)

**Who and when.** Only owner devices, in the foreground on Wi-Fi or desktop, after reading the member log and `ownerView` in the same session. Cadence is weekly (`gcIntervalDays`, default 7), tightening to daily when usage reaches 75% of `storageQuotaGb`. Before starting, the device lists `gc-log/` from its last seen key, considers only entries whose key and verified envelope signer belong to a current owner, and skips the run if any such owner's newest entry is younger than the cadence.

`ObjectStore` gains `delete(keys: string[]) → Promise<{ deleted: string[]; failed: Array<{ key: string; status?: number }> }>` (S3 `DeleteObjects`, up to 1,000 keys per call). Subject to the M4 B2 spike (Open Questions), on a versioned bucket this hides the current version without version-delete permission, and the lifecycle rule purges hidden versions later. `list` returns `ObjectEntry = { key, size, lastModified }`. Ages always come from the bucket's `lastModified`, never from writer-controlled envelope headers.

**Vault-wide watermark (`globalCovered`).** Compute `globalCovered[d] = min` of `doc.covered[d]` across all docs in `ownerView` (`0` if any doc omits `d`). Because owner compaction advances unchanged docs' `covered[d]` up to `contiguousAcceptedSeq[d]`, `globalCovered[d]` advances cleanly across the vault with zero `GetObject` calls, keeping `planCleanup` (Detailed Implementation Plan, item 31) a pure function with no `GetObject` calls on `updates/`.

**What can be deleted.** Every rule also requires that the object is at least 24 hours old (`now - lastModified >= 24h`).

| Object | Deletable when |
|---|---|
| `updates/<d>/<seq>` | For `d` in `knownDevices`: `seq <= globalCovered[d]` **and** older than `gcGraceDays` (default 180 days). For `d` not in `knownDevices`, or `d` in `removed` with `seq > effectiveCutoff[d]`: older than `gcGraceDays` (reclaims leaked-QR or hostile-ex-member junk). |
| `snapshots/docs/<docId>/<hash>` | No kept owner manifest (each owner's newest 10, read once per run) references it, and it is not in the current `ownerView`. |
| `snapshots/manifest/<d>/<n>` | `d` is an owner device and the manifest is not among its newest 10, **or** `d` is not an owner. |
| `keys/secret/<n>/*` | `n` is below the current epoch, and the current epoch's `secret-epoch` entry is older than 30 days by its bucket `lastModified` (found by matching the first 16 Base32 characters of its hash against `members/log/` keys in the listing; if not found, the old epochs are kept). |
| `join-requests/<inviteId>/*` | Older than 7 days. |
| `blobs/<hash>` | Never in R2 (deleted only once history trimming ships). |
| `members/log/*`, `gc-log/*`, `vault.json` | Never. |

"Kept" means not deletable under this table.

**Run.**

1.  List `<vaultId>/` in one straightforward weekly pass, capped at 100 pages (100,000 objects) per run as a DoS safety valve (if truncated, set `usageTruncated: true` and emit a quota warning). Full listing accurately counts uncompacted tails, attachments, and rogue prefixes in `usage` while costing ~50 Class C calls once a week (~7/day).
2.  Read the newest 10 manifests per owner (at most `10 × owners` reads per run) to build `referencedSnapshots`, then compute the candidate set with `planCleanup(listing, ownerView, referencedSnapshots, memberState, adoptedCutoffs, now, opts)` (capping deletions at 5,000 keys per run so a spam cleanup stays bounded).
3.  Re-read the newest owner manifests and drop any candidate that became referenced.
4.  Write an O(1)-size `gc-log/<timeMs13>-<ownerDeviceId>` **first**: `{ deletedCountsByPrefix: Record<string, number>, deletedBytes: number, usage: { bytes: number, objects: number }, usageTruncated?: boolean }`.
5.  Delete candidates in chunks of 1,000 and call `quarantine.drop(deletedKeys)`.

Two owners running cleanup concurrently is safe, because each candidate set is safe on its own and coverage and age only grow.

**Lifecycle check.** "Check bucket" inspects the configured bucket versioning and enabled `NoncurrentVersionExpiration` lifecycle rules (`hiddenVersionDays = min` enabled `NoncurrentDays` matching the bucket/vault prefix, or `null`) and reports **pass** only if `hiddenVersionDays >= 30`. Less than 30 → warning (G17). `null` → warning that deleted files will never free space. No versioning → warning that overwritten or hidden files cannot be restored.

**Gap and overwrite detection (D20), inside the poller.** For each polled device `d`, the poller tracks `contiguousAcceptedSeq[d]` (starting at `globalCovered[d]` on fresh catch-up). When a newly listed `seq` skips numbers:
*   If the skipped `seq`s are `<= globalCovered[d]` (for example, a device returning after being offline longer than `gcGraceDays`), treat the gap as legitimate GC, trigger snapshot catch-up from `ownerView`, and advance the cursor to `globalCovered[d]`.
*   If any skipped `seq` is `> globalCovered[d]`, emit a `missing-update` warning: ``Update file `<key>` is missing from the bucket`` (linked to `docs/help/restore-hidden-file.md`). Clicking "Retry" or "Sync now" re-checks active `missing-update` keys via `get` and clears the warning once restored.
*   If a re-downloaded object (quarantine retry or on-demand fetch) fails its signature, emit an `overwritten-update` warning: ``Update file `<key>` was overwritten``.

No device reads old `gc-log` entries to explain gaps.

**Usage display.** Every device shows the `usage` from the newest owner-signed `gc-log` entry: `"1.2 GB of 10 GB"`, with a warning style at ≥ 75% of `storageQuotaGb` (default 10) or when `usageTruncated` is true.

### 10. Remove (G14, D14, D16)

The owner opens Members, picks a person or one device, and confirms. The plugin then:

1.  **Fixes the cutoff.** List `updates/<deviceId>/` for each removed device. `cutoffs[deviceId]` = the highest `seq` present.
2.  **Appends** the signed `remove` (encrypted under the current epoch `n`, so removed devices can still read it).
3.  **Rotates the vault secret.** Generate `secret[n+1]`, seal the key ring (epochs `1..n+1`) to every remaining active device (`activeDevices`) and the recovery key at `keys/secret/<n+1>/…`, then append `secret-epoch { epoch: n+1, recipients }` encrypted under epoch `n+1`. Sealed rings are written before the entry, so any active device that folds the entry can immediately open its ring.
4.  **Uploads a heartbeat batch** (§1), so every polling member switches within one poll.

Removing one device of a person who has other devices removes only that device. The person's other devices remain in `activeDevices` and keep working with no re-invite.

Removed devices read the `remove` when they next see a member's batch or restart, show `"You were removed from this vault"`, and halt all sync components (`Poller`, `Uploader`, `Compactor`, `GC`). Their local vault stays as it is. A modified build could keep reading and writing the bucket with the shared credential, but it cannot decrypt anything written under epoch `n+1`, and members quarantine its batches above `effectiveCutoff` (§4).

**Concurrent removals or add+remove races.** If two owners rotate at the same time (or one approves an `add` while another removes a device), both create epoch `n+1` and the lowest entry hash wins (§3 rule 5). Whenever `!setEqual(winningEpoch.recipients, activeDevices)`, `needsNewEpoch()` is true and the first owner device to fold both entries creates epoch `n+2` for `activeDevices`.

**Replace bucket credential (manual, rare).** Needed only if a removed member actively vandalizes the bucket (D14). The owner creates a new bucket key in the provider console, deletes the old key immediately if damage is ongoing, enters the new key in Settings (which saves to `SecureStore` and calls `plugin.reinitializeSync()`), and shares the updated Re-link QR (§7) with active members. Devices still holding the old key receive `403`, pause all sync activity, and display `"Bucket access denied. You may have been removed, or the bucket key was replaced. Ask an active member for a re-link code"`. No S3 credentials are ever written into immutable `members/log/*`.

### 11. Recovery key (D19)

*   **Creation** at "Create vault": a separate Ed25519 key pair. The public half goes into the genesis entry as `recoveryPublicKey`, and every key ring is also sealed to it at `keys/secret/<n>/recovery` (`recipientId = "recovery"`, §6). The 32-byte seed plus a 20-bit checksum (`sha256("op2p-recovery-v1" ‖ seed)[0..20b]`) is shown once as 14 groups of 4 RFC 4648 Base32 characters (13 seed groups + 1 checksum group, case-insensitive on input). The user confirms by typing the checksum group, or chooses `"Skip (not recommended)"`.
*   **Use:** the command `"Recover owner access"` on a new device. Enter the recovery code and scan a Re-link QR from any surviving active member (or enter the bucket address, new credential from the provider console, `vaultId`, and `genesisHash` from `vault.json`). The device runs `fetchLatestKeyRing()` for `recovery`, reads `members/log/` anchored at `genesisHash`, signs an `add` for itself as a new owner device (creating a new owner `Person` with the entered display name) using the recovery key, seals the current key ring to itself, uploads a heartbeat, and runs normal catch-up. Rule 2 in §3 accepts recovery-key signatures.
*   **Warning:** while the vault has exactly one owner device and no recovery key, the Members section shows a persistent warning. Because the bucket is encrypted, losing every member device without a recovery key makes the bucket unreadable.

### 12. Authors in history (G13)

[history.service.ts](../../src/core/history/history.service.ts) takes a `resolveDeviceId` callback today. R2 widens it to `resolveAuthor(peer) → HistoryAuthor`, supplied by `core.members`, and detects genesis changes directly inside `HistoryService.getHistory(doc, docId)` before calling `resolveAuthor`:

*   **Genesis commits (inside `HistoryService`):** if `change.deps.length === 0 && change.timestamp === 0` and (for notes) `peer === genesisPeerFor(docId, textAtGenesis)`, attribute directly to `{ kind: 'initial' }` (`"Initial content"`) without invoking `resolveAuthor`.
*   **Main peer → device (`core.members`):** O(1) lookup in a table of `deriveMainPeer(publicKey)` for every device in `MemberState.knownDevices`.
*   **Bridge peer → device (`core.members`):** progressive geometric derivation of `bridgePeer(publicKey, k)` across `knownDevices` in waves (`1..16`, `17..128`, `129..1024`, `1025..4096`, cached in memory). Needs no stored state, so it works after cleanup deletes the batches that declared `k`.
*   **Device → person (`core.members`):** from `MemberState`, giving `{ kind: 'member', personId, displayName, deviceName, removed }`; anything unmatched → `{ kind: 'unknown' }` (`"Unknown device"`).

[history-collator.ts](../../src/core/history/history-collator.ts) keeps its session-window grouping while updating `addEditorIfMissing` to deduplicate editors and call `getColor` ([history-utils.ts](../../src/core/history/history-utils.ts)) on `personId` (falling back to `peerId` for initial/unknown) and propagating `removed?: boolean` to `CollatedEditor`. Sessions display `"displayName (deviceName)"`, a `"removed"` badge for removed members, and the existing `"external edit"` tag. Revert and "Restore deleted note" stay R1's forward changes.

### 13. Divergence check (G18)

Inside [content-fetcher.ts](../../src/core/sync/content-fetcher.ts) and [poller.ts](../../src/core/sync/poller.ts)'s import step (using the cached `ownerView` held by `SyncCore`): whenever a fetched note's local version equals an owner manifest entry's `vv`, the device compares `sha256(text)` with the entry's `textHash`. A mismatch emits a `divergence` warning (``This device's copy of `<name>` differs from the owner snapshot``) and writes a diagnostics record. The vault doc is not checked. Nothing is repaired automatically.

### 14. Settings, envelope, ports, and layering

*   **Envelope (D24):** R1's envelope, redefined in place at `formatVersion: 1`, `minReaderVersion: 1`. Header fields: `encryption: 'data-key' | 'sealed' | 'none'`, `epoch?` (required iff `'data-key'`), and optional `memberHeads`, `bridgeKs`, `adopts: Record<deviceId, number>`. New kinds: `member`, `invite`, `join-request`, `grant`, `sealed-key`, `gc-log`. `DecodedEnvelope` exposes raw wire `headerBytes` for AEAD AAD.
*   **Ports:** `ObjectStore` gains `delete(keys) → Promise<{ deleted: string[]; failed: Array<{ key: string; status?: number }> }>`, `list` returns `ObjectEntry` (`{ key, size, lastModified }`), and `getBucketMetadata(prefix?)` extends R1's existing `versioning`/`lifecycle` result with `hiddenVersionDays: number | null` (from enabled rules whose prefix is empty or a prefix of `prefix`). `SecureStore` gains `delete(key)`. There is no `KeyAdmin` port and no runtime `setBucketCredential` hot-swap callback.
*   **Layering:** core owns every `SecureStore` key name (in `members/crypto.ts`): `'device-key'`, `'bucket-credential'`, and `'key-ring'`. [local-secure-store.ts](../../src/adapters/obsidian/local-secure-store.ts) is updated from R1's hardcoded `p2p-device-key-` prefix to a generic `p2p-<key>-<vaultId>` namespace plus `delete(key)` via `app.saveLocalStorage(resolvedKey, null)`. [s3-object-store.ts](../../src/adapters/storage/s3-object-store.ts) receives credentials from [bootstrapper.ts](../../src/bootstrapper.ts) and never reads `SecureStore` itself. Shared bucket helpers (`listAllKeys`, `listAllPrefixes`, `extractSegmentAfterPrefix`, `putCreateOnly`, `sha256Hex`) move into `src/core/sync/store-utils.ts`.
*   **Settings (D23, D24):** the schema changes in place. Secret fields (`s3AccessKeyId`, `s3SecretAccessKey`) leave `data.json` for `SecureStore`; non-secret bucket address fields (`s3Endpoint`, `s3Region`, `s3BucketName`) remain in `data.json`. New settings: `gcGraceDays: 180`, `gcIntervalDays: 7`, `storageQuotaGb: 10`. A Members section, built with Obsidian's `Setting` API like the rest of [settings.ts](../../src/settings.ts): person and device list with roles and fingerprints, Invite, Add device, Remove, recovery key status, and `"Show re-link code"` (available to all active members).
*   **Sync tab:** quarantine list, missing or overwritten file warnings, ignored non-owner snapshots, divergence warnings, last owner snapshot age, and storage usage.

## Alternatives Considered

The alternatives for the system as a whole (LiveSync, Remotely Save, Syncthing, Relay.md, hub servers, P2P-first, fast polling, the leader snapshot, MLS, plain-folder and Git durable layers, Nostr mailbox) and R1-specific choices are covered in [serverless-sync-r1.md](serverless-sync-r1.md) (Alternatives A–V) and are not repeated here. This section covers decisions specific to R2.

### Identity and access

#### Alternative W: Unsigned phase-1 identity (QR-shared random secret plus a `personName` per device)

*   **Pros:** Much less code. No member log, no owner role, no signatures on membership.
*   **Cons:** Anyone holding the secret can claim any name. Edits cannot be attributed reliably. Revoking one person requires rotating the secret manually on every device.
*   **Reason for Rejection:** Leaves impersonation wide open — any member or key holder could forge edits under another member's or owner's name, failing the authorship and access-control goals (G10, G13).

#### Alternative X: One bucket key per device through the provider key API

*   **Pros:** A removed device loses bucket access immediately, so it cannot hide, overwrite, or spam files. Keys and member-log devices match one to one.
*   **Cons:** Works only on B2. Every owner device must hold an account-wide key-admin credential (`writeKeys`/`deleteKeys`), expanding blast radius if an owner phone is stolen. Every device link depends on an owner device with that credential, and B2's per-account key limit is a hard ceiling.
*   **Reason for Rejection:** Cryptographic removal (D16) revokes read access to subsequent epochs and rejects future writes uniformly across every S3-compatible provider without storing account-wide key-admin credentials on user devices. Rare post-removal storage vandalism is bounded by versioning, spending caps, and manual credential replacement (D14).

#### Alternative Y: One bucket key per person, with a key-admin credential on every owner device

*   **Pros:** Fewer provider keys than Alternative X, and a removed person loses B2 bucket access immediately.
*   **Cons:** Requires a multi-owner `keys/persons/` escrow prefix, a two-way single-device removal modal with a half-revoked state that still allows writes during the member-log window, re-inviting a person's surviving devices when one phone is lost, key-admin rotation on owner removal, and manual workarounds on every non-B2 provider. A stolen owner phone carries an account-wide credential.
*   **Reason for Rejection:** Higher complexity and worse single-device revocation ergonomics than cryptographic epoch rotation under a single shared bucket credential (D14, D16), while exposing an account-wide key-admin credential on owner phones.

#### Alternative Z: Join-only scoped key in the invite QR

*   **Pros:** A leaked QR cannot list or download the vault's ciphertext.
*   **Cons:** Requires a provider key API and an account-wide key-admin credential on every owner device, breaking provider portability.
*   **Reason for Rejection:** With bucket encryption (D16), a leaked invite QR carrying the shared credential exposes only ciphertext and storage metadata (D15), which does not justify carrying an account-wide key-admin credential.

#### Alternative AA: Defer vault secret to R3 and keep a plaintext bucket until Phase 2

*   **Pros:** Smaller R2 diff; encryption code waits for a later release.
*   **Cons:** Without bucket encryption, removal has to rely on provider key deletion (Alternatives X/Y), forcing R2 to build and maintain provider key-management infrastructure that Phase 2 makes obsolete, and the first public release would store notes in plaintext.
*   **Reason for Rejection:** The vault secret, sealing primitive, and epoch rotation are required for provider-independent removal anyway; adding one HKDF derivation turns them into full bucket encryption in R2 with less total code than provider key management.

#### Alternative AB: Keep `mirror/`, encrypted in rclone-crypt format (instead of D17)

*   **Pros:** A backup that standard external tools can decrypt with the recovery key without the plugin.
*   **Cons:** Requires implementing and testing a second encryption format and key derivation scheme on top of the envelope format.
*   **Reason for Rejection:** Deferred to Phase 2 to keep R2's cryptographic surface to one AEAD format; in R2, disaster recovery goes through the plugin and the recovery key (§11).

#### Alternative AC: Hide blob names with an HMAC (instead of `blobs/<sha256(plaintext)>`)

*   **Pros:** A holder of only the bucket credential cannot confirm whether a known attachment exists in the vault.
*   **Cons:** Needs a second, epoch-independent key so deduplication survives epoch rotation, and changes R1's content-addressed blob path contract.
*   **Reason for Rejection:** Deferred to Phase 2 alongside general metadata hiding to keep R2 to a single key derivation.

#### Alternative AD: Strict cutoff with no adoption (instead of §4 adoption)

*   **Pros:** Simpler batch acceptance rule without `header.adopts`.
*   **Cons:** With a shared credential, a removed device can upload above the cutoff before noticing removal. Any member that imported such a batch before folding `remove` and built on it would leave its own later batches permanently stuck in Loro's pending queue on every other device.
*   **Reason for Rejection:** Permanent causal deadlock for innocent active members is unacceptable; integer `adopts: Record<deviceId, number>` piggybacking on `contiguousAcceptedSeq[d]` prevents the deadlock without tracking per-batch hashes.

#### Alternative AE: In-band `set-bucket-credential` member-log op for credential replacement

*   **Pros:** Online devices rotate to a new bucket credential without scanning a Re-link QR.
*   **Cons:** Stores long-lived S3 secrets permanently inside never-deleted `members/log/*`, threads a runtime credential hot-swap callback across 5 layers (`S3ObjectStore`, `bootstrapper`, `SyncCore`, `Poller`, `members/service`), and requires extra heartbeat tracking so owners know when it is safe to delete the old key — even though active vandalism requires deleting the old key immediately anyway.
*   **Reason for Rejection:** Duplicates the Re-link QR flow already required for offline devices and owner recovery while adding permanent secret storage in the member log and 5-layer hot-swap plumbing for a rare emergency path.

### Proving authorship

#### Alternative AF: Signed peer-claim files in the bucket (instead of D18)

*   **Pros:** Bridge peers stay random, requiring no change to `disk-bridge.ts`.
*   **Cons:** Adds an extra bucket write per bridge merge, extra reads on every reader, and ordering hazards whenever batches arrive before their claim file.
*   **Reason for Rejection:** Extra network round-trips and out-of-order holdback states compared to deterministic derivation from the device key.

#### Alternative AG: Bridge peers from the device key plus a random 16-byte nonce, with `peerOwners` tables

*   **Pros:** Avoids searching over counter `k` when resolving History authors.
*   **Cons:** Forces 16-byte nonces through `disk-bridge.ts`, `outbox.ts`, batch headers, a persisted `LocalStore('meta', 'peerOwners')` table, and manifest `peerOwners` maps so history survives batch cleanup. Also misattributes deduplicated rule-A2 genesis peers to a single device when two devices create the same note offline.
*   **Reason for Rejection:** A small integer counter `k` (`1..4096`) is stateless to re-derive in progressive waves, and detecting genesis commits inside `HistoryService` handles rule-A2 deduplication accurately with zero persisted peer-owner tables.

#### Alternative AH: Credit every op to the batch signer, and forbid only other members' main peers (instead of D18)

*   **Pros:** No change to R1 disk-bridge code and zero verification overhead.
*   **Cons:** A member can reuse another member's bridge peer, and devices can disagree about authors depending on which batch arrived first.
*   **Reason for Rejection:** Leaves a bridge-peer impersonation gap that undermines G10 and G13.

### Recovery

#### Alternative AI: No recovery key until Phase 2, with a "start a new vault from this one" fallback (instead of D19)

*   **Pros:** No extra secret for users to store in R2.
*   **Cons:** Losing every owner device forces creating a new vault ID, re-uploading the entire vault, and re-inviting every collaborator.
*   **Reason for Rejection:** Total owner-device loss should not disrupt every collaborator or force a full re-upload.

#### Alternative AJ: No recovery key, only a warning until there are two or more owner devices (instead of D19)

*   **Pros:** Minimal code and no recovery secret to manage.
*   **Cons:** Offers no recovery when all owner devices are lost together (theft, fire, or single-owner device loss before adding a second device).
*   **Reason for Rejection:** Fails to protect against simultaneous loss of all owner devices (especially critical once the bucket is encrypted under D16). R2 keeps the single-owner warning (§11) alongside the optional recovery key.

### Snapshot trust

#### Alternative AK: Trust any member's manifest

*   **Pros:** Simplest; matches R1's behavior.
*   **Cons:** A buggy or dishonest editor can omit changes or inject changes credited to someone else; cleanup would then delete the raw update files.
*   **Reason for Rejection:** Violates snapshot integrity (G15) and makes GC unsafe; non-owner snapshots must never be loaded (D22).

#### Alternative AL: Any device compacts, and owners countersign after rebuilding

*   **Pros:** Compaction runs while owners are offline.
*   **Cons:** Under D22 an uncountersigned snapshot cannot be loaded by any device, so editor compaction delivers zero sync, catch-up, or GC benefit while owners are offline. Owners must still rebuild every changed doc from raw updates *plus* download and import the editor's snapshot, run canonical change-JSON diffs, maintain a parallel `snapshots/verified/` hierarchy, pay extra Class C list calls, and discard rebuilds on mismatch.
*   **Reason for Rejection:** Strictly more compute, memory, network reads, and code than owner-only compaction (D21) with no sync benefit once D17 removes the plaintext mirror.

#### Alternative AM: Refuse to start a new device until an owner snapshot exists (instead of D21)

*   **Pros:** Bounds new-device startup work.
*   **Cons:** Blocks onboarding a new device whenever no owner has compacted yet.
*   **Reason for Rejection:** A new device must be usable even while no owner has produced a snapshot; replaying from `seq` 1 pays with a longer initial tail instead of blocking startup.

#### Alternative AN: Start a new device from a non-owner manifest, with a warning (instead of D21)

*   **Pros:** Fast setup in every case.
*   **Cons:** Reintroduces forged-snapshot risk. Because Loro cannot strip imported ops after the fact, a forged op stays permanently in that device's history and propagates through its own batches.
*   **Reason for Rejection:** Directly compromises G15 with irreversible CRDT contamination.

### Deletion and tampering

#### Alternative AO: Each device deletes only files under its own prefix

*   **Pros:** Avoids cross-device trust for deletion.
*   **Cons:** Grants delete authority to every editor, allowing a buggy or hostile editor to wipe its own history; shared prefixes (`snapshots/docs/`, `blobs/`) have no single owning device.
*   **Reason for Rejection:** Centralizing deletion on owner devices after owner-manifest coverage prevents editors from wiping history and gives clear ownership over shared prefixes.

#### Alternative AP: A grace period of about 30 days

*   **Pros:** Smaller steady-state update-file footprint.
*   **Cons:** Shorter window to rebuild from raw updates if a snapshot bug surfaces, and devices offline for 1–2 months must perform full snapshot catch-up more frequently.
*   **Reason for Rejection:** A 6-month default (`gcGraceDays = 180`, user-configurable) provides a wider safety margin for raw-update recovery at modest storage cost (~20–90 MB per device).

#### Alternative AQ: Each reader finds the last valid version of a hidden or overwritten file itself (instead of D20)

*   **Pros:** Readers self-repair without owner intervention.
*   **Cons:** Requires extra S3 version-listing requests on every device, does not work on providers without versioning, and leaves the bucket damaged.
*   **Reason for Rejection:** Detection plus manual console restore covers rare tampering without adding version-traversal complexity to every reader in R2.

#### Alternative AR: An owner device restores hidden or overwritten files in the bucket (instead of D20)

*   **Pros:** Repairs the bucket once for everyone before the lifecycle purge.
*   **Cons:** Adds signed tamper-report messaging and version-restore S3 APIs while readers remain blocked until an owner comes online anyway.
*   **Reason for Rejection:** Deferred to Future Improvements; detection plus a clear restore guide keeps R2 focused on core membership and cleanup.

### Removal

#### Alternative AS: Remove from the member log without rotating the secret

*   **Pros:** Least code.
*   **Cons:** Under one shared bucket credential and an unchanged secret, the removed device keeps decrypting every new note indefinitely.
*   **Reason for Rejection:** Epoch rotation is required to revoke read access to subsequent edits under D14.

#### Alternative AT: Revocation by having every remaining member rescan a new QR

*   **Pros:** Avoids key-ring sealing and rotation code.
*   **Cons:** Forces every remaining member to perform a manual QR rescan every time anyone is removed.
*   **Reason for Rejection:** Breaks G14's zero-action requirement for remaining members; automatic epoch rotation handles routine removals without user friction.

## Non-Functional Requirements

*   **Security & Privacy.**
    *   **What R2 closes:** non-members cannot get edits applied (G10). Members cannot write under another member's peer ID or smuggle vault-doc mutations under a genesis peer (G10, D18). Enveloped vault payloads, attachments, and join-request `deviceName` are encrypted (G17, D16), so a leaked bucket credential or invite QR exposes only ciphertext and storage metadata (D15). Removed devices cannot decrypt anything written under the new epoch on any provider (G14). Pinned `genesisHash` prevents fake-genesis privilege escalation, and per-owner grant slots prevent invite squatting. No device loads a snapshot not signed and wire-hashed by an owner (G15, D22). The shared credential cannot delete specific file versions (G17).
    *   **What stays open:**
        *   Object names (device IDs, doc IDs, blob hashes), sizes, timing, and plaintext envelope headers are visible to anyone holding the bucket credential (Alternative AC; Phase 2).
        *   Anyone holding the shared credential, including a removed member, can hide, overwrite, or add files. Member-log entries, batches, and manifests are signed, so tampering is detected rather than accepted; restore is manual (D20), and ongoing abuse requires manual credential replacement + Re-link QR (§10).
        *   A stolen member device holds the key ring and can read everything until removed. A stolen owner device can also sign member-log entries and manifests until removed.
        *   Edits written by an active member between a removal and the moment that member folds the new epoch (normally one poll) are encrypted under the old epoch, which the removed device still holds.
        *   A leaked recovery key gives full owner control and access to the key ring (D19).
        *   A removed member keeps what they already synced and every epoch secret up to their removal.
    *   **Where secrets live:** device private keys, `{ accessKeyId, secretAccessKey }`, and cached key rings live only in `app.saveLocalStorage` via `LocalSecureStore` (D23). Sealed copies in the bucket are encrypted to one recipient each (XChaCha20-Poly1305 under an X25519 ECDH key). No account-wide provider key-admin credential exists on any device.
*   **Performance & Latency.**
    *   Sync latency is unchanged from R1: ≤ 130 s end to end (using `DEFAULT_POLL_INTERVAL_SECONDS = 90`). Members notice a member-log change within one poll of the owner's heartbeat batch.
    *   Joining: the invitee receives its grant within one owner discovery cycle (≤ 15 min while an owner is in the foreground, or at the owner's next launch), plus one 60 s grant check.
    *   Owner compaction of an unfetched doc: one snapshot download plus the accepted batches touching it since `ownerView`, one doc in memory at a time.
    *   Encryption: one XChaCha20-Poly1305 pass per object (24-byte nonce + 16-byte tag), negligible relative to network latency. Removal adds one sealed key ring per remaining active device (~100 bytes plus 32 bytes per epoch).
    *   **Account-wide B2 request budget** (8-hour active day, Class C cap 2,500/day, R1 method, with `DEFAULT_POLL_INTERVAL_SECONDS` updated from R1's 60 s to 90 s in M4 and `updates/` 15-minute discovery removed):
        *   Batch polling for 3 active devices at 90 s (2 active remote prefixes each, 320 ticks/day × 2 × 3): `1,920` calls/day (saving 96/day from dropping 15-minute `updates/` discovery).
        *   Member-log reads (launch, resume, "Sync now", heartbeat-triggered; no idle polling): ≈ `30–60` calls/day across 3 devices.
        *   Owner `join-requests/` listing every 15 minutes in foreground: ≈ `32`/day per owner device (`64`/day for **two** owner devices).
        *   Weekly full-vault cleanup (~50 pages for 50,000 objects, amortized over 7 days, plus `gc-log/` checks) and manifest lists on compaction: ≈ `15–25` calls/day.
        *   **Total ≈ 2,029–2,069 calls/day (< 2,500)** with 3 devices (including two owner devices). A fourth device at 90 s exceeds the cap, as in R1. Usage counters arrive in R3 (M9).
        *   Invitee grant checks are `ListObjectsV2` (Class C, capped at ≤ 480 per 8-hour wait during one-time onboarding).
*   **Storage.** Covered update files (~20–90 MB per device per 6-month grace period), superseded manifests, unreferenced snapshots, expired join requests, and post-cutoff/non-member junk are reclaimed weekly. Attachments (`blobs/`), `members/log/`, `gc-log/`, and full CRDT note history inside snapshots are never deleted in R2 and grow monotonically until opt-in history trimming ships. Hidden versions take extra space for the lifecycle period (≥ 30 days).
*   **Rollout & Rollback.**
    *   R1 + R2 ship together as the first published version (`0.3.0`).
    *   No migration code (D24). Development vaults made with R1 builds are recreated: create a new vault, then copy notes into it.
    *   Rollback to an R1 development build is not supported.

## Risks & Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| **Stolen or compromised owner device** | Holds the key ring and owner signing key, so it can read everything and sign member-log entries and manifests until removed. | Onboarding and README instruct owners to remove a lost device immediately, which rotates the vault secret. No account-wide provider credential exists on any device. Hidden versions survive ≥ 30 days. |
| **Hostile removed member with the shared credential** | Can hide, overwrite, or add files, and fill the storage quota. Cannot read new-epoch data, forge genesis, squat on owner grant slots, or get edits applied. | Versioning with a lifecycle rule ≥ 30 days ("Check bucket"), provider spending caps (documented in README), gap and overwrite detection (D20), 100-page GC safety cap, and manual credential replacement + Re-link QR (§10). |
| **Removed device rewrites its own old batches** (`seq <= effectiveCutoff`, with its own valid signature) | Devices that read the new version get different ops than devices that read the old one. | Devices that already imported the batch keep their copy, and owners compact from what they imported, so new devices start from owner snapshots built on the original. The divergence check (§13) reports mismatches. The previous version survives as a hidden version for restore. |
| **Every member device lost and no recovery key** | The bucket is encrypted, so its contents are permanently unreadable. | The recovery key is offered at setup, and a persistent warning shows while there is one owner device and no recovery key (§11). |
| **Concurrent removals or add+remove races leave mismatched `epoch.recipients`** | A removed device could read the new epoch, or a newly added device could be locked out (`no-key`). | §3 rule 5: `needsNewEpoch()` checks `!setEqual(epoch.recipients, activeDevices)`; the first owner device to fold both entries creates a reconciling epoch. Must be covered by a simulation test in M5. |
| **No owner device online for a long time** | No new snapshots, so new devices replay longer tails and cleanup pauses. | Tails stay correct (D21). The Sync tab shows the age of the last owner snapshot. The single-owner warning (§11) encourages a second owner device. |
| **Loro API missing on the target version** | Peer checks prefer `decodeImportBlobMeta`. | M4 spike (item 2). Fallback: import into a throwaway doc and read `version()`. |
| **Deleting something still needed** | Data loss. | 24-hour floor on every deletable object. Coverage comes strictly from `globalCovered[d]` across owner manifests (never advancing past quarantine or gaps). Blobs are never deleted in R2. `gc-log` is written before deleting. Property tests run cleanup during concurrent compaction, crashes, and slow devices before M7 ships. |
| **Hidden versions never purged, or purged too early** | Storage never frees, or tampering cannot be undone. | "Check bucket" verifies enabled lifecycle rules have `hiddenVersionDays >= 30` and warns when there is no rule or no versioning. |
| **Quarantine or bucket filling up with junk** | A leaked invite QR or a removed device fills the bucket and Sync tab. | `Poller` polls only `activeDevices` (ignoring rogue prefixes). Weekly full-vault cleanup deletes non-member and post-cutoff junk batches after the grace period, and drops their quarantine entries. |

--------------------------------------------------------------------------------

## Additional Resources

*   [serverless-sync-concepts-brief.md](serverless-sync-concepts-brief.md): §D+G (cryptographic identity), §R (removal), §G′ (snapshot trust), Build plan M4–M7.
*   [serverless-sync-design.md](serverless-sync-design.md): §6 (reclaiming space, B2 lifecycle caveat), §7 (identity, trust, revocation, recovery), §8 (history and revert).
*   [serverless-sync-r1.md](serverless-sync-r1.md): bucket protocol, envelope, manifest merge, and R1 D3/D8/D11 deferrals resolved by R2.
*   Backblaze B2 documentation (`https://www.backblaze.com/docs/cloud-storage-application-keys` and `https://www.backblaze.com/docs/cloud-storage-lifecycle-rules`): application key capabilities (`readBuckets`, `writeFiles`, `deleteFiles`), lifecycle rules (`daysFromHidingToDeleting`), and Caps & Alerts (spending caps).
*   Cryptographic libraries: `@noble/curves` (`https://github.com/paulmillr/noble-curves` — Ed25519, `ed25519.utils.toMontgomery`/`toMontgomerySecret`), `@noble/ciphers` (`https://github.com/paulmillr/noble-ciphers` — XChaCha20-Poly1305), `@noble/hashes` (`https://github.com/paulmillr/noble-hashes` — HKDF, sha256).

## Future Improvements

*   **Owner-driven restore** of hidden or overwritten files (Alternative AR), and **reader self-repair** from the previous valid version (Alternative AQ).
*   **Encrypted mirror readable by standard tools** (Alternative AB) and **hidden blob names** (Alternative AC), in Phase 2.
*   **Recovery key rotation** (a `set-recovery` op that also re-seals the key ring).
*   **Role and name changes** (`set-role`, `set-profile`) once a UI needs them.
*   **Agent identities** with the headless runner (brief decision 22).
*   **Opt-in history trimming** with Loro shallow snapshots, together with blob deletion.
*   **Snapshot packing** (from R1) to cut catch-up requests.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Work is ordered by milestone. Each milestone passes `npm run build`, `npm run lint`, `npm test`, `npm run test:smoke`, and its exit test. **Nothing deletes bucket objects until M7.** Paths are relative to the repo root (against the merged R1 codebase). Wire layouts, schemas, and exported interfaces are pinned in §§1–14 and below; item 2 records only the two external spikes. No item depends on a type, field, or function that a later milestone introduces.

### M4: Member log, encryption, peer proofs, invites, quarantine

#### 1. `package.json`, `package-lock.json` (Modify)

*   **Type / Scope**: Build configuration.
*   **Proposed Changes**: Add `@noble/ciphers@^1.3.0` (XChaCha20-Poly1305; matches the `@noble/curves@^1.9.7` and `@noble/hashes@^1.8.0` CJS/ESM subpath layout under Jest). In the release commit, bump `version` to `0.3.0` together with `manifest.json`, `versions.json`, `DEFAULT_PLUGIN_VERSION` in `src/core/sync-core.ts`, and the inline `'0.2.0'` fallbacks in `src/core/sync/uploader.ts` (line 129) and `src/core/sync/compactor.ts` (lines 404, 443, 876).

#### 2. `docs/designs/serverless-sync-r2-spike.md` (Create)

*   **Type / Scope**: Documentation.
*   **Proposed Changes**: Record the results of the two external spikes in Open Questions: (1) B2/R2/MinIO shared-credential behavior (`readBuckets` versioning/lifecycle reads, S3 `DeleteObjects` hiding without `deleteFiles`, lifecycle purge) and (2) whether `decodeImportBlobMeta` on `loro-crdt@^1.21.1` lists update peers without import (otherwise §4 uses the throwaway-doc fallback). If a result forces a fallback, update §4 or §9 before coding continues.

#### 3. `src/core/ports.ts` (Modify)

*   **Type / Scope**: Core interfaces.
*   **Proposed Changes**:
    *   `export interface ObjectEntry { key: string; size: number; lastModified: number; }`
    *   `ObjectStore.list` returns `Promise<{ entries: ObjectEntry[]; prefixes: string[]; truncated: boolean }>`.
    *   `ObjectStore.delete(keys: string[]): Promise<{ deleted: string[]; failed: Array<{ key: string; status?: number }> }>`.
    *   `ObjectStore.getBucketMetadata(prefix?: string): Promise<BucketMetadata>`; `BucketMetadata` gains `hiddenVersionDays: number | null`.
    *   `ObjectStoreError.op` gains `'delete'`.
    *   `SecureStore` gains `delete(key: string): void`.
    *   All R1 callers of `list(...).keys` move to `entries` in this milestone (items 5, 15, 16).

#### 4. `src/core/testing/in-memory-object-store.ts` (Modify)

*   **Type / Scope**: Test double.
*   **Proposed Changes**:
    *   Keep the existing `now?: () => number` option for `lastModified`; compute `size`.
    *   `hiddenVersionDays` comes from the existing `options.metadata` (`options.metadata?.hiddenVersionDays ?? null`); `getBucketMetadata(prefix?)` ignores `prefix`.
    *   `delete(keys)` hides the current version on a versioned store; a missing key counts as deleted (S3 semantics). `failNext('delete')` makes the next call return every key in `failed`.
    *   Update `duplicateListResults` and `reorderListSeed` to transform `ObjectEntry[]`.
    *   Fault hooks `simulateHide(key)`, `simulateRestore(key)`, and `simulateOverwrite(key, bytes)`; a `rogue()` view that ignores `ifNoneMatch`.
    *   `plaintextScan(strings: string[]): void` scans the raw stored bytes of every object and throws an `Error` naming the first key and string found.

#### 5. `src/core/sync/store-utils.ts` (Create); `src/core/sync/compactor.ts`, `src/core/sync/content-fetcher.ts`, `src/core/sync/uploader.ts`, `src/core/sync/poller.ts`, `src/core/bridge/disk-bridge.ts`, `src/core/sync-core.ts`, `tests/sim/sim-device.ts`, `tests/core/disk-bridge.test.ts` (Modify)

*   **Type / Scope**: Core refactor.
*   **Proposed Changes**: Move the duplicated helpers `listAllKeys`, `listAllPrefixes`, `extractSegmentAfterPrefix`, `putCreateOnly`, and `sha256Hex` into `src/core/sync/store-utils.ts` and update every caller, including the `sha256Hex` imports in `tests/sim/sim-device.ts` and `tests/core/disk-bridge.test.ts`. Existing R1 tests continue to pass.

#### 6. `src/core/sync/envelope.ts` (Modify)

*   **Type / Scope**: Core module.
*   **Proposed Changes**:
    *   Redefine the R1 envelope in place (D24): `formatVersion: 1`, `minReaderVersion: 1`, `encryption: 'data-key' | 'sealed' | 'none'`, `epoch?: number` (required iff `'data-key'`), optional `memberHeads?: string[]`, `bridgeKs?: number[]`, `adopts?: Record<string, number>`.
    *   Kinds gain `'member' | 'invite' | 'join-request' | 'grant' | 'sealed-key' | 'gc-log'` with the `(kind, encryption)` allowlist: `'none'` only for `'join-request'`; `'sealed'` only for `'grant' | 'sealed-key'`; `'data-key'` for `'batch' | 'snapshot' | 'manifest' | 'member' | 'invite' | 'gc-log'`.
    *   Writer API: `encodeEnvelope(header, payload: Uint8Array | ((rawHeaderBytes: Uint8Array) => Uint8Array), sign)`. When a function is passed, `encodeEnvelope` encodes the header once and passes the exact bytes to it, so the AEAD AAD equals the bytes on the wire.
    *   Keep `decodeEnvelope` (parse only) separate from `verifyEnvelope(envelope, expectations?)` (signature, `deviceId === deriveDeviceId(publicKey)`, `(kind, encryption)`, `expectedVaultId`, `expectedDeviceId`; returns `'ok' | 'unsupported' | { invalid: string }`). `DecodedEnvelope` exposes `headerBytes: Uint8Array`. Remove the `header.parts` bounds check from `verifyEnvelope` (it moves to `verifier.ts` after decryption, item 13).
    *   Recovery-signed `member` envelopes set `header.publicKey = recoveryPublicKey` and `header.deviceId = deriveDeviceId(recoveryPublicKey)`; `verifyEnvelope` treats them like any other signer and `foldMemberState` checks the key (item 9).
    *   Key builders: `memberLogKey(vaultId, seq, hash16)`, `inviteKey`, `joinRequestKey`, `grantKey(vaultId, inviteId, ownerDeviceId)`, `secretKeyRingKey(vaultId, epoch, recipientId)` (`epoch` zero-padded to 12 digits), `gcLogKey(vaultId, timeMs, ownerDeviceId)`. Remove `mirrorKey` (its only callers are deleted in item 16).

#### 7. `src/core/sync/device-identity.ts` (Modify)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: Store the private key under the core key name `'device-key'` (resolved by `LocalSecureStore` to `p2p-device-key-<vaultId>`, item 19). Remove `deviceKeyStorageKey` and change `loadOrCreate(secureStore, random?)` (the store is already vault-scoped). Add `x25519PrivateKey(): Uint8Array` (via `ed25519.utils.toMontgomerySecret`) and `fingerprint(): string` (`deviceId.slice(0, 12).toUpperCase()` formatted `XXXX-XXXX-XXXX`). `deriveMainPeer(publicKey): bigint` is unchanged.

#### 8. `src/core/members/crypto.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: All member cryptography and the `SecureStore` key constants `SECURE_KEY_DEVICE = 'device-key'`, `SECURE_KEY_BUCKET_CREDENTIAL = 'bucket-credential'`, `SECURE_KEY_RING = 'key-ring'`.
    *   `seal(recipientEd25519Pub, plaintext, aad): Uint8Array` and `open(myX25519Priv, sealed, aad): Uint8Array | null`, with the wire layout and HKDF of §7 (`ed25519.utils.toMontgomery` for the recipient; `open` derives `recipientX25519Pub = x25519.getPublicKey(myX25519Priv)` for the salt). Helper `sealAad(vaultId, recipientId, purpose) = utf8(vaultId) ‖ 0x00 ‖ utf8(recipientId) ‖ 0x00 ‖ utf8(purpose)`.
    *   `KeyRing = { vaultId: string; secrets: Array<{ epoch: number; secret: Uint8Array }> }`, MessagePack-encoded. `SecureStore` holds `bucket-credential` as JSON `{ accessKeyId, secretAccessKey }` and `key-ring` as Base64 MessagePack. `cacheKeyRing(secureStore, ring)` and `loadKeyRing(secureStore)`.
    *   `createEpoch(store, signer, vaultId, n, recipients, recoveryPublicKey?): Promise<MemberOp>` writes `keys/secret/<pad12(n)>/<deviceId>` (and `/recovery`) sealed envelopes, then returns the `secret-epoch` op.
    *   `fetchLatestKeyRing(store, vaultId, recipientId, myX25519Priv): Promise<{ keyRing: KeyRing; signerDeviceId: string } | null>`: lists `keys/secret/` with `delimiter: '/'`, parses epoch directories numerically, picks the highest one containing `recipientId`, checks `verifyEnvelope`, opens the ring, and returns it without caching. Callers cache it only after confirming `state.owners.has(signerDeviceId)` (item 9, item 24).
    *   `dataKey(vaultId: string, epoch: number, secret: Uint8Array): Uint8Array`; `sealPayload(key, plaintext, rawHeaderBytes, random)`; `openPayload(keyRing, epoch, ciphertext, rawHeaderBytes): { ok: true; plaintext: Uint8Array } | { ok: false; reason: 'no-key' | 'bad-auth' }`; `sealBlob(key, epoch, plaintext, objectKey, random)`; `openBlob(keyRing, wireBytes, objectKey, expectedSha256Hex): { ok: true; plaintext: Uint8Array } | { ok: false; reason: 'no-key' | 'bad-auth' | 'hash-mismatch' | 'malformed' }`.
    *   `bridgePeer(publicKey: Uint8Array, k: number): bigint` for `1 <= k <= 4096` (throws `RangeError` outside), matching `deriveMainPeer` and `genesisPeerFor`.
    *   Recovery code: `createRecoveryKey(random): { code: string; publicKey: Uint8Array; seed: Uint8Array }` and `parseRecoveryCode(code): { seed: Uint8Array; publicKey: Uint8Array } | null`. The 32-byte seed is encoded on its own as 52 RFC 4648 Base32 characters (13 groups of 4; the 4 trailing pad bits must be zero on decode); the top 20 bits of `sha256("op2p-recovery-v1" ‖ seed)` are encoded on their own as 4 Base32 characters (group 14). Decoding strips hyphens and whitespace and is case-insensitive.

#### 9. `src/core/members/log.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**:
    *   Types `MemberEntry`, `MemberOp` (`genesis`, `add`, `remove`, `secret-epoch`), `Person`, `Device`, and `MemberState` exactly as in §3 (`removed: Record<deviceId, { cutoff: number; removalEpoch: number }>`). Payloads are MessagePack.
    *   `encodeEntry(op, parents, signer, keyRing, epoch, random): { key: string; bytes: Uint8Array; hash: string }` (`hash` = 64-char lowercase hex SHA-256 of the wire bytes; key `<pad12(seq)>-<base32(sha256).slice(0, 16)>`).
    *   `MemberLogStore`:
        *   pins `genesisHash` in `LocalStore('meta', 'genesisHash')`;
        *   keeps `LocalStore('meta', 'memberLog')` as `Array<{ key: string; hash: string; bytes: Uint8Array }>`, never dropping entries;
        *   lists `members/log/` without `startAfter`, downloads only keys absent from that store, and rejects a download unless `base32(sha256(bytes)).slice(0, 16)` equals the key's hash part and `entry.seq` equals the key's seq;
        *   calls `fetchLatestKeyRing()` before decrypting an entry with an unknown `epoch`, and caches the ring once the fold shows its signer is an owner;
        *   exposes `heads()`, `missing(heads)`, and `state()`.
    *   `foldMemberState(entries, genesisHash): { state: MemberState; invalid: Array<{ hash: string; reason: string }> }` implementing §3 rules 1–5, including the recovery-signer check (`header.publicKey` equals the ancestor state's `recoveryPublicKey`) and the `max` merge of `{ cutoff, removalEpoch }`. Helpers `isKnown`, `isActive`, `roleOf`, `mainPeerTable()`, `needsNewEpoch()` (`!setEqual(epoch.recipients, activeDevices)`).

#### 10. `src/core/members/service.ts` (Create)

*   **Type / Scope**: Core module, exposed as `core.members`.
*   **Proposed Changes**: Reads the bucket address from `CreateSyncCoreOptions.bucketAddress` (item 17) to build QR payloads. Exported types and methods:
    *   `PendingJoinRequest = { inviteId: string; personId: string; displayName: string; role: 'owner' | 'editor'; deviceId: string; deviceName: string; fingerprint: string; expiresAt: number }`.
    *   `createVault(opts: { displayName: string; deviceName: string; recoveryPublicKey?: Uint8Array }): Promise<{ genesisHash: string }>`: uses the core's `vaultId`; writes `vault.json`, epoch 1 sealed rings, and the genesis entry; pins `genesisHash`. Must run before `core.start()` (item 18).
    *   Owner side: `createInvite(opts: { displayName: string; role: 'owner' | 'editor'; personId?: string }): Promise<{ qrPayload: string; inviteId: string; expiresAt: number }>`; `refreshJoinRequests(): Promise<PendingJoinRequest[]>` (skips `dismissedInvites` and invites with any `grant/*`); `approve(inviteId): Promise<void>` (`add`, heartbeat, `grant/<myOwnerDeviceId>`); `reject(inviteId): void` (adds to `LocalStore('meta', 'dismissedInvites')`, pruned after 24 h).
    *   Any active member: `relinkCode(): string`.
    *   Invitee side: `submitJoinRequest(qrPayload: string, deviceName: string): Promise<{ inviteId: string; fingerprint: string; expiresAt: number }>` (pins `genesisHash`, writes `LocalStore('meta', 'pendingJoin')`, posts the request, maps `412` to `"This invite was already used"`); `checkGrantOnce(): Promise<'pending' | 'approved' | 'expired'>` (verifies the grant signer is an owner and this device has an `add` in the log anchored at `genesisHash`, then caches the ring and clears `pendingJoin`); `pendingJoinStatus()`; `cancelPendingJoin()` (clears `pendingJoin`, `bucket-credential`, and `genesisHash`).
    *   Observables `members$: ReadableObservable<MemberState | null>` and `joinRequests$: ReadableObservable<PendingJoinRequest[]>`.
    *   M5 adds `removeMember`, `reepochIfNeeded`, `recoverOwner`, and `resolveAuthor` (item 24).

#### 11. `src/core/bridge/disk-bridge.ts` and `src/core/model/note-store.ts` (Modify)

*   **Type / Scope**: Core modules.
*   **Proposed Changes**:
    *   `DiskBridgeOptions` gains `publicKey: Uint8Array`. `pickBridgePeer(doc)` returns `{ peer: bigint; k: number }` for the smallest `k` in `1..4096` whose `bridgePeer(publicKey, k)` is absent from `doc.version()` and differs from `mainPeer`; it throws `RangeError` if all 4,096 are taken.
    *   `NoteLocalUpdate` and `NoteStore.importLocalFork(docId, forkBytes, bridgeK)` gain `bridgeK?: number`.

#### 12. `src/core/sync/outbox.ts` and `src/core/sync/uploader.ts` (Modify)

*   **Type / Scope**: Core modules.
*   **Proposed Changes**:
    *   `OutboxEntry` and `AppendOutboxInput` gain `bridgeK?: number`. No `genesis` flag is needed: `packBatch` already emits one `BatchPart` per outbox entry.
    *   `UploaderOptions` gains `random: Random`, `memberLog`, `getKeyRing: () => KeyRing | null`, and `onSyncHalted: (reason: 'removed' | 'auth-denied') => void` (called on `403`).
    *   `executeFlush()` returns without error while `getKeyRing()` is `null` (pending join), so outbox edits wait silently.
    *   `packBatch` fills `header.bridgeKs` with unique `bridgeK` values and closes a batch before a 65th distinct value; it sets `header.memberHeads` from `memberLog.heads()` and encrypts the payload with `sealPayload` (current epoch, raw header bytes as AAD) and blobs with `sealBlob`.
    *   `uploadHeartbeat(opts?: { adopts?: Record<string, number> }): Promise<void>` writes a zero-part batch; it runs under the same single-flight lock and `highWaterSeq` as `executeFlush`.

#### 13. `src/core/sync/verifier.ts` (Modify)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: Keep `BatchVerifier` and `VerifyBatchExpectations`, adding `expectedSeq?: number` (parsed from the object key). `BatchVerifier.verify(decoded, expectations, memberState, adoptedCutoffs, keyRing)` is synchronous and assumes `Poller` already ran the once-per-poll refresh (§4 step 1). In order:
    1.  `verifyEnvelope` with `kind === 'batch'`, `encryption === 'data-key'`, and `header.seq === expectedSeq`;
    2.  membership with `effectiveCutoff = max(removed[d].cutoff, adoptedCutoffs[d] ?? 0)` and, for adopted batches, `header.epoch <= removed[d].removalEpoch`;
    3.  `openPayload` with `decoded.headerBytes` as AAD;
    4.  `header.parts` bounds against the plaintext;
    5.  peer proofs (`bridgeKs.length <= 64`, `1 <= k <= 4096`, `deriveMainPeer`, `bridgePeer`, note-only single-change `genesisPeerFor`, `VAULT_DOC_ID` rejected).

    Returns `'unsupported' | { status: 'ok'; plaintext: Uint8Array } | { status: 'quarantine'; reason: QuarantineReason }`. Seq mismatch, signature, bounds, and AEAD failures map to `'bad-signature'`.

#### 14. `src/core/sync/quarantine.ts` (Create)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `QuarantineEntry` as in §5, stored in `LocalStore('meta', 'quarantine')`. Methods `add(entry)`, `list()`, `lowestSeqByDevice(): Record<string, number>`, `recheck(tryAccept: (entry: QuarantineEntry) => Promise<'accepted' | 'still-quarantined' | 'missing'>): Promise<string[]>` (drops `'accepted'` and `'missing'` entries; returns accepted keys), `drop(keys)`, and `quarantine$: ReadableObservable<QuarantineEntry[]>`.

#### 15. `src/core/sync/poller.ts` (Modify)

*   **Type / Scope**: Core module.
*   **Proposed Changes**:
    *   `DEFAULT_POLL_INTERVAL_SECONDS` goes from `60` to `90` (NFR budget).
    *   Polled prefixes come only from `MemberState.activeDevices`, plus removed devices whose `contiguousAcceptedSeq[d] < effectiveCutoff[d]`. R1's 15-minute `updates/` prefix discovery and `POLLER_DEVICES_META_KEY` are removed.
    *   Per batch: `decodeEnvelope` → `verifyEnvelope` → if `memberHeads` or `epoch` is unknown, the once-per-poll `members/log/` read and `fetchLatestKeyRing()` → `verifier.verify(...)` → import `plaintext` parts. Owners list `join-requests/` on launch, resume, "Sync now", and every 15 minutes in the foreground.
    *   `LocalStore('meta', 'contiguousAcceptedSeq')` and `LocalStore('meta', 'missingSeqs')` (unresolved gap seqs per device). After each import or recheck, `contiguousAcceptedSeq[d] = min(highestAcceptedSeq[d], lowestQuarantined[d] - 1, lowestMissing[d] - 1)`.
    *   `LocalStore('meta', 'adoptedCutoffs')` is `max`-merged from `header.adopts` of accepted batches whose signer is in `activeDevices` only.
    *   On a `MemberState` or `adoptedCutoffs` change: for each newly folded `remove` with `contiguousAcceptedSeq[d] > removed[d].cutoff`, call `uploader.uploadHeartbeat({ adopts: { [d]: contiguousAcceptedSeq[d] } })`; run `quarantine.recheck`; if `needsNewEpoch()` on an owner device, call `options.onNeedsNewEpoch?.()` (optional; wired in M5, item 24); if this device is removed, call `onSyncHalted('removed')`.
    *   Gap check (§9): `PollerOptions.getGlobalCovered?: () => Record<string, number>` defaults to `() => ({})` (until M6 wires it, item 29; no deletion happens before M7, so every gap before then is reported). A skip at or below `globalCovered[d]` triggers snapshot catch-up. A skip above it adds to `missingSeqs` and emits `missing-update` through `PollerOptions.onWarning`. Retry or "Sync now" re-reads each missing key with `get` and calls `onClearWarning` when it is back. A signature failure on re-download emits `overwritten-update`.
    *   On `403`: `onSyncHalted('auth-denied')`.

#### 16. `src/core/sync/compactor.ts` and `src/core/sync/content-fetcher.ts` (Modify)

*   **Type / Scope**: Core modules (M4 encryption and member-log compatibility).
*   **Proposed Changes**:
    *   Both: `list(...).entries`; device iteration from `MemberState.knownDevices` and `contiguousAcceptedSeq` instead of `POLLER_DEVICES_META_KEY` and `listAllPrefixes('updates/')`; `catchUpVault` and `ContentFetcher.executeFetch` call the new `verifier.verify(...)` and slice the decrypted `plaintext`; constructors take `random: Random` for `sealPayload`.
    *   Snapshot and manifest envelopes use `encryption: 'data-key'` through `encodeEnvelope`'s encrypt callback and `openPayload` on read.
    *   `ContentFetcher.fetchBlob` decrypts with `openBlob`; on `no-key` it calls `fetchLatestKeyRing()` once and retries, then returns `null` and logs on any remaining failure.
    *   `Compactor` gains `stop()`, used by `SyncCore` when sync halts (item 17).
    *   Delete the R1 mirror (D17): `writeMirror`, `META_MIRROR_HASHES_KEY`, `MIRROR_INDEX_PATH`, `MirrorIndexPayload`, `MirrorWriteResult`, `CompactionResult.mirrorWrittenPaths`, and the `writeMirror` call in `executeCompaction`.
    *   Owner-only compaction, unfetched-doc rebuild, `textHash`, and divergence checks follow in M6 items 28–29.

#### 17. `src/core/sync-core.ts`, `src/core/sync/diagnostics.ts`, and `src/core/index.ts` (Modify)

*   **Type / Scope**: Core composition root and status types.
*   **Proposed Changes**:
    *   `CreateSyncCoreOptions` gains `bucketAddress?: { endpoint: string; region: string; bucket: string }`. Construct `members/` (`log`, `crypto`, `service`) behind one `core.members` facade.
    *   Pass `identity.publicKey` to `DiskBridge`, forward `bridgeK` from `NoteStore.onLocalUpdate` to `outbox.append`, and route `DiskBridge.blobReader` only through `contentFetcher.fetchBlob(blobHash)` (removing the direct `objectStore.get(blobKey(...))` fallback at lines 331–340 and the unused `blobKey` import).
    *   Remove `SyncCore.createVault` and `CreateVaultResult` (replaced by `core.members.createVault`).
    *   `SyncWarning = { id: string; kind: 'missing-member-log' | 'invalid-member-log' | 'missing-update' | 'overwritten-update' | 'ignored-manifest' | 'divergence' | 'storage-quota'; message: string; helpPath?: string; key?: string; detectedAt: number }`, deduplicated by `id`. `SyncCore` gains `quarantine$`, `warnings$: ReadableObservable<SyncWarning[]>`, and `retryQuarantine()`.
    *   `start()` with `pendingJoin` present keeps `Poller`, `Uploader`, and `Compactor` stopped and runs `checkGrantOnce` every 60 s in the foreground until it returns `'approved'` (then starts normally) or `'expired'`.
    *   `onSyncHalted(reason)` stops `Poller`, `Uploader`, and `Compactor`, emits a `SyncNotice` of kind `'removed'` or `'auth-denied'` (both added to the union), and sets `BackupStatus.syncHaltedReason`.
    *   `diagnostics.ts`: `BackupStatus` gains `syncHaltedReason?: 'removed' | 'auth-denied'`; `BackupStatusObservable.update` drops the key when `undefined`, as it does for `readOnlyReason`.
    *   `checkBucket`: calls `getBucketMetadata(vaultId + '/')`; the fallback literal at line 898 gains `hiddenVersionDays: null`; `BucketCheckResult` gains `warnings: string[]` (`hiddenVersionDays < 30` → warning; `null` → `"deleted files will never free space"`; no versioning → `"overwritten or hidden files cannot be restored"`).
    *   `index.ts` re-exports `MemberState`, `Person`, `Device`, `SyncWarning`, `PendingJoinRequest`, `QuarantineEntry`.

#### 18. `src/bootstrapper.ts` and `src/main.ts` (Modify)

*   **Type / Scope**: Shell and plugin entry point.
*   **Proposed Changes**:
    *   `start()` requires the S3 address in `settings` and `'bucket-credential'` in `LocalSecureStore(app, settings.vaultId)`; it passes `bucketAddress` to `createSyncCore`.
    *   New `P2PSyncPlugin` methods, delegating to `P2PBootstrapper`:
        *   `checkBucketWithConfig(address, credential): Promise<BucketCheckResult>` uses a transient `S3ObjectStore` (no `vaultId` needed).
        *   `createVaultWithSetup({ address, credential, displayName, deviceName, recoveryPublicKey? })`: generate `vaultId`; save the address and `vaultId` to `plugin.settings` and the credential to `LocalSecureStore(app, vaultId)`; construct `SyncCore` without starting it; `await core.members.createVault(...)`; then `core.start()`. The caller runs `createRecoveryKey()` and `RecoveryCodeModal` (confirm or skip) first, so the genesis entry only carries a confirmed recovery key.
        *   `joinWithInviteQr(qrPayload, deviceName)`: save the address, `vaultId`, and credential; construct `SyncCore` without starting it; `await core.members.submitJoinRequest(...)` (writes `pendingJoin`); then `core.start()` (pending-join mode, item 17).
        *   `applyRelinkQr(qrPayload)`: reject if `genesisHash` differs from the pinned value; save the address and credential; `reinitializeSync()`.
    *   Subscribe to `core.quarantine$`, `core.warnings$`, and `core.members.joinRequests$`, bridging to `src/ui/loroStore.ts`. For each `inviteId` not seen before, show one clickable Obsidian `Notice` that opens `ApprovalModal`; pending requests also appear in the Members section.
    *   `src/main.ts`: replace `ShowLinkQrModal` with `ShowRelinkQrModal` and `InvitePersonModal`, and wire `"Show join status"` into `registerCommands`.

#### 19. `src/adapters/storage/s3-object-store.ts` and `src/adapters/obsidian/local-secure-store.ts` (Modify)

*   **Type / Scope**: Storage and secure-store adapters.
*   **Proposed Changes**:
    *   `s3-object-store.ts`: `delete(keys)` through `DeleteObjects` in chunks of 1,000, returning `{ deleted, failed }`; `list` returns `ObjectEntry[]` from `Size` and `LastModified`; `getBucketMetadata(prefix?)` considers only `Status === 'Enabled'` rules whose prefix is empty or satisfies `prefix.startsWith(rulePrefix)`, sets `hiddenVersionDays` to the minimum `NoncurrentVersionExpiration.NoncurrentDays` (or `null`), and reports `lifecycle: 'none'` when only disabled rules exist. Credentials stay constructor-injected.
    *   `local-secure-store.ts`: remove `DEVICE_KEY_PREFIX` and `deviceKeyStorageKey`; make the `vaultId` constructor argument required; resolve every key as `p2p-${key}-${vaultId}`; implement `delete(key)` with `app.saveLocalStorage(resolvedKey, null)`.

#### 20. `src/settings-types.ts`, `src/settings.ts`, and `src/adapters/obsidian/commands.ts` (Modify)

*   **Type / Scope**: Settings and commands.
*   **Proposed Changes**:
    *   `settings-types.ts`: remove `s3AccessKeyId`, `s3SecretAccessKey`, and `hasCompleteS3Settings`; keep `s3Endpoint`, `s3Region`, `s3BucketName`; default `pollIntervalSeconds` to `90`; add `gcGraceDays: 180`, `gcIntervalDays: 7`, `storageQuotaGb: 10`.
    *   `settings.ts`:
        *   Access key and secret inputs write nothing until the user clicks `"Save credentials & reconnect"`. Before a vault exists, that button is replaced by "Check bucket" (`checkBucketWithConfig`) and "Create vault" (`createVaultWithSetup`, after `RecoveryCodeModal`). After a vault exists, it saves to `LocalSecureStore` and calls `reinitializeSync()` (manual credential replacement, §10).
        *   Numeric inputs (minimum 1) for `gcGraceDays`, `gcIntervalDays`, and `storageQuotaGb`.
        *   Poll interval copy and placeholder (lines 234, 237) change from `60` to `90`.
        *   Show `BucketCheckResult.warnings`. Remove the `ShowLinkQrModal` import.
        *   Members section (Obsidian `Setting` API): persons with role, devices, and fingerprints; pending join requests; `"Invite person"` and `"Add device for…"` (owners); `"Show re-link code"` (all active members).
    *   `commands.ts`: replace `"Show link QR"` with `"Show re-link code"`; add `"Show join status"` (opens `JoinWaitingModal`); `checkBucket` shows `warnings` in its notice.

#### 21. `src/ui/link-modals.ts` (Modify) and `src/ui/members/modals.ts` (Create)

*   **Type / Scope**: UI modals.
*   **Proposed Changes**:
    *   `link-modals.ts`: `ShowInviteQrModal` and `ShowRelinkQrModal` encode the `v: 1` payloads of §7 (`type: 'invite' | 'relink'`, fields `accessKeyId` and `secretAccessKey`) and replace R1's `LINK_QR_WARNING` with "Anyone with this code can read encrypted objects and object names, but not their contents." `ScanLinkQrModal` accepts `v: 1` only and dispatches on `type` to `plugin.joinWithInviteQr` (then opens `JoinWaitingModal`) or `plugin.applyRelinkQr`. Remove `ShowLinkQrModal` and the R1 format.
    *   `members/modals.ts`: `InvitePersonModal` (display name and role, then `createInvite` and `ShowInviteQrModal`); `JoinWaitingModal` (fingerprint, status, expiry; Cancel calls `core.members.cancelPendingJoin()`, clears `settings.vaultId`, and stops the grant timer); `ApprovalModal` (name, role, device name, fingerprint; Approve and Reject); `RecoveryCodeModal` (shows the 14 groups once and asks for group 14). M5 adds `RemoveModal` and `RecoverOwnerModal`.

#### 22. `src/ui/loroStore.ts`, `src/ui/components/views/SyncView.svelte`, `src/ui/components/sync/BackupStatus.svelte`, `src/adapters/obsidian/status-bar.ts` (Modify); `src/ui/components/sync/Quarantine.svelte` (Create)

*   **Type / Scope**: UI stores and Sync tab.
*   **Proposed Changes**:
    *   `loroStore.ts` gains `quarantineEntries` and `syncWarnings` stores.
    *   `Quarantine.svelte` is a "Held back" list grouped by device, with reason, count, and Retry.
    *   `SyncView.svelte` renders it and a warnings panel. A `missing-update` or `overwritten-update` warning links to the published `docs/help/restore-hidden-file.md` URL on the project's GitHub repository (opened with `window.open`). "Check bucket" shows `warnings`.
    *   `BackupStatus.svelte` shows a `syncHaltedReason` banner next to the existing `readOnlyReason` banner; `status-bar.ts` shows `"Removed from vault"` or `"Bucket access denied"` for it.

#### 23. Tests for M4 (Create / Modify / Delete)

*   **Type / Scope**: Unit, adapter, smoke, and simulation tests.
*   **Proposed Changes**:
    *   Create `tests/core/member-log.test.ts`:
        *   a second genesis is rejected by the pinned `genesisHash`;
        *   add and remove; concurrent add vs. remove (remove wins); re-add after remove;
        *   two owners at the same `seq` (both valid; the full list never drops `<seq>-AAAA` after `<seq>-ZZZZ`);
        *   ancestor-state validity; owners removing each other;
        *   a recovery-signed entry is accepted only with a matching `recoveryPublicKey`;
        *   concurrent `remove` entries merge `{ cutoff, removalEpoch }` with `max`;
        *   epoch tie by lowest hash; `needsNewEpoch` after concurrent removals and after concurrent add + remove;
        *   a key whose hash part or seq does not match its bytes is rejected.
    *   Create `tests/core/members-crypto.test.ts`: `seal`/`open` round trip, wrong recipient, tampering, AAD mismatch; `dataKey` stability; `sealPayload`/`openPayload` with raw header AAD; unknown epoch → `no-key`; `fetchLatestKeyRing` after a GC'd middle epoch; `openBlob` `hash-mismatch`; `bridgePeer` returns a deterministic `bigint`; recovery code round trip, checksum, and nonzero pad bits rejected.
    *   Create `tests/core/verifier-members.test.ts`:
        *   each quarantine reason; a late `add` turns quarantine into accepted;
        *   main, declared bridge, and single-change note genesis peers are accepted;
        *   these are `foreign-peer`: a genesis peer on `VAULT_DOC_ID`, a mixed genesis part, more than 64 `bridgeKs`, `k > 4096`, an undeclared `k`, and a borrowed main peer;
        *   `header.seq` differing from the key seq → `bad-signature`;
        *   an adopted post-cutoff batch is accepted only with `epoch <= removalEpoch`.
    *   Create `tests/core/quarantine.test.ts`: persistence, `lowestSeqByDevice`, `recheck` outcomes, `drop`.
    *   Create `tests/core/members-service.test.ts`:
        *   `createVault` seals epoch 1 and pins `genesisHash`;
        *   the invite Ed25519 proof verifies; a second request → `412`;
        *   expiry stops grant polling;
        *   `approve` writes `add`, heartbeat, and `grant/<ownerDeviceId>`; the invitee rejects a grant from a non-owner;
        *   `reject` persists `dismissedInvites`; `cancelPendingJoin` clears state;
        *   `relinkCode` works for editors and owners.
    *   Create `tests/ui/link-modals.test.ts`: `v: 1` invite and relink encode/decode and `type` dispatch.
    *   Create `tests/sim/members.test.ts` (Concepts Brief M4 exit test): offline invite with later approval; quarantine then acceptance; impersonation and replay blocked; convergence; `plaintextScan()` finds no note text, file names, display names, or device names.
    *   Delete `tests/core/mirror-writer.test.ts`.
    *   Modify, for `entries`, encryption, `SecureStore.delete`, `publicKey`, member-log setup, and mirror removal:
        *   `tests/core/in-memory-object-store.test.ts` (including replacing `expect('delete' in store).toBe(false)` with `delete` tests);
        *   `tests/core/envelope.test.ts`, `tests/core/verifier.test.ts`, `tests/core/uploader.test.ts` (bridge `k` chunking, encryption, heartbeat, no-key gate), `tests/core/poller.test.ts` (active-device polling, on-demand reads, `contiguousAcceptedSeq`, adoption heartbeat, gap warning and clearing, `403`);
        *   `tests/core/compactor.test.ts` (mirror assertions removed), `tests/core/content-fetcher.test.ts`, `tests/core/disk-bridge.test.ts`;
        *   `tests/sim/sim-device.ts`, `tests/sim/harness.ts`, `tests/sim/harness.test.ts`, `tests/sim/bucket-sync.test.ts` and `tests/sim/catch-up.test.ts` (`makeSecureStore` gains `delete`; devices create or join a vault first);
        *   `tests/smoke/core-smoke.ts` (vault creation, invite and approve, an encrypted batch exchange);
        *   `tests/adapters/s3-object-store.test.ts` (`delete` chunking and partial failure; enabled, disabled, and prefix-scoped lifecycle rules; and its `LocalSecureStore` suite at lines 462–484 for the `p2p-<key>-<vaultId>` scheme and `delete`).

### M5: Collaboration, history authors, removal, recovery

#### 24. `src/core/members/service.ts` and `src/core/sync-core.ts` (Modify)

*   **Type / Scope**: Core modules.
*   **Proposed Changes**:
    *   `removeMember(target: { personId: string } | { deviceId: string }): Promise<void>` per §10: list prefixes for cutoffs, append `remove` (epoch `n`), `createEpoch(n+1, activeDevices, recoveryPublicKey)`, append `secret-epoch` (epoch `n+1`), heartbeat. It refuses to remove the last owner device unless `recoveryPublicKey` exists.
    *   `reepochIfNeeded(): Promise<void>` on owner devices; `sync-core.ts` passes it to `Poller` as `onNeedsNewEpoch`.
    *   `recoverOwner(opts: { code: string; displayName: string; deviceName: string }): Promise<void>`, with the bucket address, credential, `vaultId`, and `genesisHash` already saved by the shell. Order: `parseRecoveryCode`; `fetchLatestKeyRing(..., 'recovery', recoveryX25519Priv)`; fold `members/log/` anchored at `genesisHash` with that ring; confirm `state.owners.has(signerDeviceId)`; `cacheKeyRing`; sign an `add` for this device as a new owner `Person` with the recovery key; seal the current ring to this device; heartbeat; catch-up.
    *   `resolveAuthor(peer: bigint): HistoryAuthor` (§12): main-peer table, then bridge-peer waves `1..16`, `17..128`, `129..1024`, `1025..4096` cached in memory, then `{ kind: 'unknown' }`.

#### 25. `src/core/history/history.service.ts`, `src/core/history/history-types.ts`, `src/core/history/history-collator.ts`, `src/bootstrapper.ts`, `src/ui/components/views/HistoryView.svelte`, `src/ui/components/views/HistoryViewAvatar.svelte`, `src/ui/components/views/HistoryViewTwoLine.svelte` (Modify)

*   **Type / Scope**: Core, shell, and UI.
*   **Proposed Changes**:
    *   `history-types.ts`: `HistoryAuthor = { kind: 'member'; personId: string; displayName: string; deviceName: string; removed: boolean } | { kind: 'initial' } | { kind: 'unknown' }`. `HistoryItem` gains `author: HistoryAuthor`; `peerName` is `"displayName (deviceName)"`, `"Initial content"`, or `"Unknown device"`. `CollatedEditor` gains `personId?: string` and `removed?: boolean`.
    *   `history.service.ts`: `getHistory(doc, docId)`. A change with `deps.length === 0` and `timestamp === 0` whose peer equals `genesisPeerFor(docId, this.getTextAt(doc, [{ peer: change.peer, counter: endCounter }]))` gets `{ kind: 'initial' }` without calling `resolveAuthor`; every other change calls `resolveAuthor(peer)`. The `resolveDeviceId` option becomes `resolveAuthor`.
    *   `history-collator.ts`: keeps session-window grouping; `addEditorIfMissing` deduplicates on `author.personId` (falling back to `peerId`), sets `initials = getInitials(author.displayName)`, calls `getColor` with the same key, and copies `removed`.
    *   `bootstrapper.ts`: `new HistoryService({ ..., resolveAuthor: (peer) => core.members.resolveAuthor(peer) })`.
    *   The three Svelte views show `peerName`, a `"removed"` badge, and the existing `"external edit"` tag, and call `getColor` with `personId ?? peerId`.

#### 26. `src/ui/members/modals.ts`, `src/settings.ts`, `src/adapters/obsidian/commands.ts`, `src/main.ts` (Modify)

*   **Type / Scope**: UI and commands.
*   **Proposed Changes**:
    *   `modals.ts` gains `RemoveModal` (confirm; then `"Bob was removed. The vault key was rotated for the remaining 4 devices."`) and `RecoverOwnerModal` (14-group recovery code; scan a re-link QR or enter the bucket address, credential, `vaultId`, and `genesisHash`; display name). On submit it saves the bucket settings through the plugin, constructs `SyncCore` without starting it, calls `core.members.recoverOwner`, then `core.start()`.
    *   `settings.ts` Members section gains Remove buttons, recovery key status, and the single-owner warning.
    *   `commands.ts` and `main.ts` gain `"Invite person"` (opens `InvitePersonModal`) and `"Recover owner access"` (opens `RecoverOwnerModal`).

#### 27. Tests for M5 (Create / Modify)

*   **Type / Scope**: Unit and simulation tests.
*   **Proposed Changes**:
    *   Create `tests/core/history-authors.test.ts`:
        *   main and bridge peers resolve without stored state;
        *   genesis ops show `"Initial content"` without bridge hashing;
        *   main and bridge peers of one person collate into one editor with one color;
        *   a removed member keeps the name with `removed: true`;
        *   an unknown peer gives `"Unknown device"`.
    *   Create `tests/core/removal.test.ts`:
        *   the cutoff is listed before `remove`;
        *   `remove` is encrypted under epoch `n` and `secret-epoch` under `n+1`;
        *   sealed rings exist only for `activeDevices` and recovery, before `secret-epoch`;
        *   a heartbeat follows;
        *   single-device removal keeps the person's other devices working;
        *   the last owner is protected without a recovery key;
        *   concurrent removals and concurrent add + remove converge to `recipients === activeDevices`.
    *   Create `tests/core/recovery.test.ts`: the ring is not cached before the signer is confirmed as an owner; a recovery-signed `add` is accepted; the recovered device syncs.
    *   Create `tests/sim/collaboration.test.ts` (Concepts Brief M5 exit test):
        *   two people edit async, and revert syncs;
        *   after removal, a `rogue()` device cannot decrypt epoch `n+1`, and its post-cutoff batches are quarantined;
        *   a slow member that imported one of them sends an `adopts` heartbeat, so every device converges;
        *   no other member acts.
    *   Modify `tests/core/history-collator.test.ts` (`HistoryItem` literals gain `author`; `resolveAuthor` replaces `resolveDeviceId`).

### M6: Owner snapshots

#### 28. `src/core/sync/compactor.ts` (Modify)

*   **Type / Scope**: Core module.
*   **Proposed Changes**:
    *   Runs only on owner devices (§8).
    *   `computeGlobalCovered(ownerView): Record<string, number>` (exported): the minimum `covered[d]` across all docs, `0` if any doc omits `d`.
    *   `currentCoveredVector()` reads `contiguousAcceptedSeq[d]` instead of `pollerCursorMetaKey`.
    *   Unfetched changed docs come from `docBatches` entries above `ownerView.get(docId)?.covered[d] ?? 0`, excluding docs with pending outbox entries and binary docs. Each is rebuilt in a throwaway doc from the `ownerView` snapshot plus accepted batches, one at a time, and evicted. A doc is skipped (no snapshot written) if any of its batches fails verification.
    *   Unchanged docs' `covered[d]` advances from `docBatches` up to `contiguousAcceptedSeq[d]`.
    *   New snapshots are keyed by `sha256(encryptedWireBytes)`. `ManifestDocEntry` gains `textHash?: string` (`sha256Hex(utf8(text))` for notes; absent for `VAULT_DOC_ID`), preserved by `mergeManifests` and `buildCumulativeManifest`.
    *   `loadMergedManifest(store, allowedSigners: ReadonlySet<string>)` reports ignored non-owner manifests to `warnings$` (`ignored-manifest`) and returns `lastOwnerSnapshotAt: number | null` (the newest `lastModified` among accepted owner manifests).
    *   `catchUpVault` indexes from `computeGlobalCovered(ownerView)` and verifies `sha256(wireBytes) === entry.snapshot` and an owner signer on the vault snapshot.

#### 29. `src/core/sync/content-fetcher.ts`, `src/core/sync/poller.ts`, and `src/core/sync-core.ts` (Modify)

*   **Type / Scope**: Core modules.
*   **Proposed Changes**:
    *   `content-fetcher.ts`: snapshots come only from `ownerView` (D22), verifying `sha256(wireBytes) === entry.snapshot` and `memberState.owners.has(signer)`; with no owner manifest, replay accepted batches from `seq` 1 (D21); prune `docBatches` by `ownerView.covered`; run the §13 divergence check after each fetch.
    *   `sync-core.ts`: cache the latest `ownerView` in memory and pass `getGlobalCovered: () => computeGlobalCovered(ownerView)` to `Poller`.
    *   `poller.ts`: run the §13 divergence check against the cached `ownerView` after each note import.

#### 30. Tests for M6 (Create / Modify)

*   **Type / Scope**: Unit and simulation tests.
*   **Proposed Changes**:
    *   Create `tests/core/owner-compaction.test.ts`:
        *   an editor never writes `snapshots/`;
        *   an owner compacts an unfetched doc to the same text and version vector as a device that imported the same batches;
        *   a doc with a failing batch is skipped;
        *   `covered` never passes a quarantined seq;
        *   a non-owner manifest (via `rogue()`) is ignored and reported; a removed owner's manifest is ignored;
        *   pre-squatted or tampered snapshot bytes fail verification;
        *   the divergence check is silent on a match and warns on a mismatch.
    *   Create `tests/sim/verification.test.ts` (Concepts Brief M6 exit test): non-owner snapshots, forged or incomplete, are never loaded. A new device started while every owner is offline gets the full text from the older owner manifest plus the tail (CUJ 12).
    *   Modify `tests/core/compactor.test.ts`, `tests/core/content-fetcher.test.ts`, `tests/core/manifest.test.ts` (`textHash` preservation), and `tests/sim/catch-up.test.ts` (owner-only compaction, `allowedSigners`, gap catch-up at or below `globalCovered`).

### M7: Owner cleanup

#### 31. `src/core/sync/gc.ts` (Create)

*   **Type / Scope**: Core module (owner devices only).
*   **Proposed Changes**:
    *   `planCleanup(listing: ObjectEntry[], ownerView, referencedSnapshots: ReadonlySet<string>, memberState, adoptedCutoffs, now: number, opts: { gcGraceDays: number; maxDeletes: number }) → { candidates: Array<{ key: string; reason: string }>; deletedCountsByPrefix: Record<string, number>; deletedBytes: number; usage: { bytes: number; objects: number } }`. It is a pure function of the §9 table, using `computeGlobalCovered(ownerView)` from item 28 and `max(removed[d].cutoff, adoptedCutoffs[d] ?? 0)` for removed devices, with `maxDeletes = 5,000`. For the `keys/secret/` rule it matches `base32(hexToBytes(memberState.epoch.entryHash)).slice(0, 16)` against the hash part of `members/log/` keys in `listing`, and keeps old epochs if none matches.
    *   `runCleanup()`:
        1.  Check preconditions: owner device, foreground, Wi-Fi or desktop, member log and `ownerView` loaded this session.
        2.  Check cadence (`gcIntervalDays`; daily at ≥ 75% of `storageQuotaGb`) against `gc-log/` entries whose key and verified envelope signer are current owners.
        3.  List the vault once, capped at 100 pages (`usageTruncated: true` and a `storage-quota` warning if hit).
        4.  Read the newest 10 manifests per owner to build `referencedSnapshots`.
        5.  Run `planCleanup`, re-read the newest owner manifests, and write the O(1) `gc-log`.
        6.  Delete in chunks of 1,000 and call `quarantine.drop(deletedKeys)`.

        A guard throws on any attempt to delete `members/log/`, `gc-log/`, `blobs/`, or `vault.json`. `403` calls `onSyncHalted('auth-denied')`. `stop()` cancels a running cleanup.

#### 32. `src/core/sync/diagnostics.ts` (Modify)

*   **Type / Scope**: Core module.
*   **Proposed Changes**: `BackupStatus` gains `storage: { bytes: number; quotaBytes: number; at: number; truncated?: boolean } | null`, `lastOwnerSnapshotAt: number | null`, and `quarantineCount: number` (`syncHaltedReason` was added in item 17). `REDACTED_KEYS` gains `'displayName'`, `'deviceName'`, `'secretAccessKey'`, `'accessKeyId'`, and `'token'`.

#### 33. `src/core/sync-core.ts`, `src/core/sync/poller.ts`, and `src/bootstrapper.ts` (Modify)

*   **Type / Scope**: Core wiring and diagnostics.
*   **Proposed Changes**:
    *   `bootstrapper.ts` passes `gcGraceDays`, `gcIntervalDays`, and `storageQuotaGb` into `SyncCoreSettings`.
    *   `sync-core.ts` constructs `gc.ts`, runs `runCleanup()` at poll step 8 on owner devices, calls `gc.stop()` from `onSyncHalted`, and fills `BackupStatus.storage` (`quotaBytes = storageQuotaGb × 1e9`) from the newest owner-signed `gc-log`, `lastOwnerSnapshotAt`, and `quarantineCount`.
    *   `core.exportDiagnostics` (`sync-core.ts:921–937`) adds member-state counts (no names), quarantine reasons, ignored non-owner manifests, and the last cleanup summary.

#### 34. `src/adapters/obsidian/status-bar.ts` and `src/ui/components/sync/BackupStatus.svelte` (Modify)

*   **Type / Scope**: UI.
*   **Proposed Changes**: `BackupStatus.svelte` shows the storage line (`"1.2 GB of 10 GB"`, warning style at ≥ 75% of `quotaBytes` or when `truncated`) and `"Last owner snapshot: 3 h ago"`. `formatStatusBarText` precedence: `syncHaltedReason`, then `readOnlyReason`, then the storage warning badge, then normal status.

#### 35. Tests for M7 (Create / Modify)

*   **Type / Scope**: Unit and simulation tests.
*   **Proposed Changes**:
    *   Create `tests/core/gc-plan.test.ts`:
        *   one case per §9 table row, and the 24-hour floor;
        *   an active-member batch above `globalCovered[d]` is kept;
        *   non-member and post-cutoff junk older than `gcGraceDays` is reclaimed and counted;
        *   snapshots in `ownerView` or `referencedSnapshots` are kept;
        *   non-owner manifests are candidates;
        *   old epochs are kept when the epoch entry is missing from `listing`;
        *   protected prefixes (including `blobs/`) throw;
        *   a recent owner-signed `gc-log` skips the run, and a forged non-owner `gc-log` does not;
        *   the 100-page cap sets `usageTruncated`, and the 5,000-key cap bounds a run.
    *   Create `tests/core/gap-detection.test.ts` (with `gc.ts`):
        *   after real cleanup, a device offline longer than `gcGraceDays` catches up from snapshots without a warning;
        *   a skip above `globalCovered[d]` warns;
        *   `simulateRestore` plus Retry clears the warning.
    *   Create `tests/sim/cleanup.test.ts` (Concepts Brief M7 exit test, `fast-check`): cleanup on two owner devices during concurrent compaction, crashes, and slow devices. A fresh device converges to identical text, and no batch above `globalCovered[d]` is ever deleted.
    *   Modify `tests/core/diagnostics.test.ts` (initial `BackupStatus` shape, new `REDACTED_KEYS`).
    *   Manual check: Verification Plan step 8.

### Documentation

| File | Action | Rationale |
|---|---|---|
| `docs/designs/serverless-sync-r2.md` | Create | This design. |
| `docs/designs/serverless-sync-r2-spike.md` | Create | External spike results (item 2). |
| `docs/designs/serverless-sync-r1.md` | Modify | Add a line under Scope linking to R2. Note that D3, D8, and D11 deferrals are resolved there, that R2 D17 stops the mirror (G7), and that R2 D24 redefines the envelope in place. R1 development vaults must be recreated. |
| `docs/designs/serverless-sync-concepts-brief.md` | Modify | Add a note under `Status: Frozen` that R2 supersedes decisions 7, 10, 11, G′, and R step 2. |
| `docs/designs/serverless-sync-design.md` | Modify | Add an R2 link under the status banner. |
| `README.md` | Modify (full R1+R2 rewrite) | Replace pre-R1 legacy docs for the first public release: creating a vault, inviting and approving, linking devices, the recovery key (and why losing every device without it makes the encrypted bucket unreadable), removal, re-link codes, manual credential replacement, the lifecycle rule (≥ 30 days), provider spending caps, and limits (visible object names and sizes, ~2-minute sync, no readable mirror). |
| `docs/help/restore-hidden-file.md` | Create | How to restore a previous version in the provider console (linked from gap warnings, D20). |
| `src/core/README.md` | Modify (full R1+R2 rewrite) | Replace pre-R1 legacy docs; document the `bridge/`, `model/`, `sync/`, `history/`, and `members/` contracts. |
| `src/core/members/README.md` | Create | Contract: three modules (`log`, `crypto`, `service`) behind `core.members`; member log outside the CRDT; causal fold; vault keys and encryption; no `obsidian` imports. |
| `src/adapters/storage/README.md` | Modify (full R1+R2 rewrite) | Replace pre-R1 legacy docs; document `S3ObjectStore` delete, metadata and lifecycle parsing, and injected credentials. |
| `src/ui/README.md`, `src/ui/components/README.md` | Modify (full R1+R2 rewrite) | Replace pre-R1 legacy docs; document `members/` modals, `link-modals.ts`, `Quarantine.svelte`, and the updated `SyncView` and `HistoryView`. |
| `CHANGELOG.md` | Modify | 0.3.0 entry: members, invites, encrypted bucket, removal with key rotation, owner snapshots, cleanup, mirror removed. Breaking change from unpublished R1 development builds (recreate vaults). |
| `manifest.json`, `versions.json`, `package.json` | Modify | Version `0.3.0` (plus `DEFAULT_PLUGIN_VERSION` in `sync-core.ts` and the inline `'0.2.0'` fallbacks in `uploader.ts` and `compactor.ts`). |

### Verification Plan

*   **Compilation/Build**: `npm run build`.
*   **Static Analysis & Linting**: `npm run lint`. The `src/core/**` import ban (R1) covers `src/core/members/**`.
*   **Unit Tests**: `npm test`, all new and updated `tests/core/**`, `tests/adapters/**`, and `tests/ui/**` files above.
*   **Simulation / Property Tests**: scenario exit tests `tests/sim/members`, `collaboration`, and `verification`, plus the `fast-check` property test `tests/sim/cleanup` with at least 200 runs per property in CI and a fixed seed list. R1's simulation tests must still pass (`G1–G6`, `G8–G9`; `G7` is superseded by D17).
*   **Node smoke test**: `npm run test:smoke`, extended so two `SyncCore`s create a vault, invite and approve on `InMemoryObjectStore`, and exchange an encrypted batch.
*   **Test Coverage Requirement**: ≥ 85% line coverage for `src/core/**` (excluding `src/core/testing/**`), as in R1.
*   **Manual E2E (R2 exit)**, real desktop (owner) + iPhone (owner's second device) + a second person's Android phone on B2:
    1.  CUJ 8: create a vault. The recovery code is shown and confirmed. New objects in the B2 console are ciphertext (download one and check).
    2.  CUJ 9: invite the second person, close Obsidian on both owner devices, the invitee joins, and approval happens the next morning. The invitee's note reaches every device.
    3.  A leaked invite QR scanned by an extra device after approval: the request fails with `"This invite was already used"`, and the extra device can list the bucket but decrypt nothing.
    4.  CUJ 10: History shows `"displayName (deviceName)"` per session and `"Initial content"` for genesis; revert syncs.
    5.  CUJ 11: remove the second person. Their phone shows `"You were removed from this vault"` and stops syncing. A batch written afterwards, downloaded from the B2 console, is ciphertext.
    6.  Remove only the owner's iPhone: the owner's other devices keep syncing with no re-invite, and the iPhone's later batches are held back on the other devices.
    7.  CUJ 12: a patched development build on the second person's phone writes a snapshot missing a paragraph. A newly linked device ignores it, still gets the paragraph, and the Sync tab names the ignored files.
    8.  CUJ 13: with `gcGraceDays` and `gcIntervalDays` set to 1 on a test vault, cleanup writes `gc-log` and deletes covered batches. After the lifecycle period, the B2 console shows reduced storage.
    9.  Hide an update file in the B2 console before other devices list it: the `"missing"` warning appears, and clicking Retry or "Sync now" after restoring the version clears it.
    10. `"Recover owner access"` on a fresh device with the recovery code and an active member's re-link QR produces a working owner device that reads and writes the bucket.
    11. Manual credential replacement: create a new B2 key, delete the old key, save it in Settings on the owner device, and check that a second device recovers after `403` by scanning the re-link QR.

--------------------------------------------------------------------------------

*Drafted with EGM*
