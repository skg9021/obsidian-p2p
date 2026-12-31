# Serverless Sync R3: Live Sync Within Seconds, Doorbell, and Orphan Rescue

*   **Author:** skg9021
*   **Status:** Proposed
*   **Date:** 2026-12-21
*   **Revised:** 2026-12-30. Aligned with finalized R2: the vault secret, epochs, rotation, and sealing live in R2 (`src/core/members/crypto.ts`, R2 D16); owner-only compaction replaces countersigning (R2 D21–D22); bridge peers use counter `k` (R2 D18); R2 is `formatVersion: 1` (R2 D24), so R3 writes `formatVersion: 2` and `settingsVersion: 2`. 2026-12-31: revised after design and implementation-readiness reviews (snapshot sidecars cut, coalesced records in encrypted trailing `BatchPartMeta`, poll- vs. fetch-time part verification, single range signer, epoch-tolerant handshake, single-owner live invites in `SecureStore`, R2 90 s poll baseline, multi-room transport, LAN WebSocket framing and mobile host discovery, doorbell per-kind key validation, implementation file list completed).
*   **Predecessors:** [serverless-sync-concepts-brief.md](serverless-sync-concepts-brief.md) (frozen; its Key Decisions win over the high-level design, except where R2/R3 Key Decisions state they are superseded), [serverless-sync-design.md](serverless-sync-design.md) (frozen high-level design), [serverless-sync-r1.md](serverless-sync-r1.md) (D1–D12), [serverless-sync-r2.md](serverless-sync-r2.md) (D13–D24). Decisions in R1 and R2 are inherited unless this doc says otherwise.
*   **Scope:** Release R3 = milestones M8–M9 of the brief's build plan. The vault secret and bucket encryption are in R2 (R2 D16). The rest of Phase 2 (encrypted readable mirror, hidden object names and sizes, DTLS fingerprint binding) is out of scope.

---

## Overview

R1 and R2 sync every change through the bucket, so a change takes about 2 minutes to reach another device. R3 adds a **live layer** so that changes arrive within seconds whenever devices can reach each other, and makes the bucket path faster when they cannot. After R3:

*   **Direct sync within seconds.** Devices connect peer-to-peer over WebRTC. They find each other through free public **Nostr relays** (signaling only, no note text). On the same LAN they connect through the restored **local server**. Both paths feed one **transport-independent sync session**, so the merge and verification code does not care how bytes arrived.
*   **Same bytes, same rules.** Every live message carries **author signature records** checked against the R2 member log and peer-proof rules exactly like a bucket batch. Loro ignores duplicates, so an edit that arrives both live and from the bucket is applied once. There is no mode switch.
*   **Private signaling.** R2's **vault secret** (R2 D16) also derives the signaling password and the room name. R2's Remove already rotates the secret, so removal closes live access with no extra step. Every connection starts with a **signed challenge**, so a peer must prove it holds a member's device key before any data flows.
*   **Seconds through the bucket when a direct connection fails.** After each bucket write, a device publishes an encrypted **doorbell** event of under 1 KB on Nostr ("device X wrote file N"). Other devices fetch that one file at once instead of waiting for R2's 90 s poll. While collaborators are online but not directly connected, the write delay shortens. Both are behind the `doorbell` flag, default on (brief decision 18).
*   **Edits survive a phone that dies after a live send.** If a device's edit reached others live but never reached the bucket, a receiver uploads the author's original signed records after a delay (**orphan rescue**, brief decision 19). The edit stays credited to its author.
*   **Visible connection state.** Each peer shows "Direct", "LAN", "Via backup (slower)", or the reason it could not connect. Request counters show usage against the free tier.

### Inherited R1/R2 concepts

R3 builds on these R1/R2 terms. Each row is a one-line reminder; the linked design is authoritative.

| Term | Meaning |
|---|---|
| **Fetched / unfetched note, `keepFullCopy`** | R1 downloads a note's content only when it is opened (content on demand, R1 D2/D7). A *fetched* note has its Loro doc on the device; an *unfetched* note exists only as an entry in the vault tree (`vaultDoc`). `keepFullCopy` fetches every note. |
| **Disk bridge** | R1 component that turns editor/file changes into Loro commits and writes imported changes back to the vault files. |
| **Outbox, batch, `BatchPart`** | R1 queue of local commits, uploaded as one encrypted batch object `updates/<deviceId>/<seq>` with one part per doc. |
| **R1 harness** | The simulation test harness in `tests/sim/harness.ts` that runs several simulated devices against an in-memory bucket. "Harness exit" is the test that must pass there. |
| **Member log, fold, `genesisHash`** | R2's signed, append-only log of membership entries (`add`, `remove`, `secret-epoch`, …). *Folding* replays it into the current member state (`activeDevices`, roles, removals). `genesisHash` is the hash of the first entry; devices pin it so a forged log cannot replace the real one. |
| **Main peer, bridge peer, `k`** | Loro peer IDs a device may write under: its main peer `deriveMainPeer(publicKey)` and up to 4,096 bridge peers `bridgePeer(publicKey, k)` with `1 <= k <= 4096` (R2 D18). Ops under any other peer are rejected as `foreign-peer`. |
| **Genesis range** | Ops R2 accepts by checking their content rather than a signer (R2 D18). They carry no signature record in R3. |
| **Vault secret, epoch, key ring, `seal`, grant** | R2's rotating symmetric secret (R2 D16). Each Remove creates a new *epoch*. A device's *key ring* is the set of epoch secrets it may use, delivered sealed to its device key (`seal` in `src/core/members/crypto.ts`) under `keys/secret/<epoch>/<recipient>` and, for a newly added device, in its *grant* object. |
| **`cutoff`, `adopts`, `effectiveCutoff[R]`** | When device R is removed, readers accept R's batches only up to `removed[R].cutoff`. A member that had already imported later batches of R raises that limit with the integer `adopts` in its own batch header. `effectiveCutoff[R]` is the resulting accepted limit (R2 §4). |
| **`contiguousAcceptedSeq[d]`** | R2's per-device count of consecutively accepted batches. Owner compaction and cleanup wait for it, so a quarantined batch stalls them for that prefix. |
| **Owner compactor, manifest, snapshot** | Only owner devices compact a doc's history into a snapshot, listed in an owner-signed manifest (R2 D21–D22). |
| **Quarantine** | R2's store for bucket objects that fail verification. They are not imported, and the Sync tab lists them with a reason (`QuarantineReason`). |
| **Recovery key** | R2's owner recovery secret (R2 D19). Recovery reads the bucket, so it needs one. |
| **`vault.json`** | R1's vault descriptor object in the bucket. |
| **B2 request classes** | Backblaze B2 bills Class A (`put`, `delete`; free), Class B (`get`, `head`; 2,500 free per day) and Class C (`list`; 2,500 free per day). |
| **R2 poll** | R2's `DEFAULT_POLL_INTERVAL_SECONDS = 90`, chosen so 3 devices stay under 2,500 Class C per day (≈ 2,029–2,069/day, R2). |
| **Phase 2** | The brief's next build phase after R3 (encrypted readable mirror, hidden object names/sizes, DTLS binding). |

---

## The Problem

After R2 the vault is encrypted, shared, and backed up, but has these limits:

1.  **Every change takes about 2 minutes (R1 D12).** Collaborators editing the same note see each other's changes in minutes, not seconds. This misses the collaboration latency goal in the high-level design (§3: "Collaboration: within seconds").
2.  **LAN sync has been off since R1.** The local server and WebRTC code are archived in `archive/live-layer/` (R1 D9). Two devices on the same desk with no internet do not sync at all.
3.  **A bucket-only path cannot be made faster for free.** Polling every few seconds breaks the free-tier request limits (high-level design §5: ~10,000 lists per device per day at 3 s). Seconds have to come from somewhere other than faster polling.
4.  **The old live code cannot be restored as it was.** It used the shared `secretKey` as room name, encryption password, and access control at once, with a constant salt instead of a per-vault one (`security.ts`, deleted in R1). It sent unsigned Loro diffs that would bypass R2's member and peer-proof checks. It also used MQTT signaling (archived permanently, R1 D9).
5.  **A live edit can be lost if its author dies before uploading.** Once edits travel live, a phone can send an edit to the desktop and then be killed, lose signal for good, or be lost before its next bucket upload. Under R1's rule that each device uploads only its own changes, the edit then exists only on the desktop and never reaches the backup.
6.  **Live access must follow removal.** R2's Remove rotates the vault secret and quarantines later batches. A live layer keyed by anything else (such as the old shared `secretKey`) would let a removed device keep finding members through signaling and learn when they are online and their IP addresses.

**Proposed solution (R3):** Rebuild the live layer around one session protocol that carries signed records, starts every connection with a signed challenge, and derives its signaling keys from R2's rotating vault secret. Then add the Nostr doorbell, the adaptive write delay, and orphan rescue on top of the same records.

---

## Goals

R3 goals continue the numbering (R1 owns G1–G9 and R2 owns G10–G19; R3 must keep them passing).

*   **G20: Direct sync within seconds.** Two member devices on different networks that can connect directly see each other's edits to a note both have fetched in **< 5 s**. On the same LAN with no internet, the same holds through the local server.
*   **G21: Live data passes the same checks as bucket data.** Every live diff is accompanied by author-signed records checked against the R2 member state and peer-proof rules (G10) before import. Batches and live diffs produce the same Loro ops, so an edit that arrives on both layers is applied once. Harness exit: forged, foreign-peer, and removed-device records, and diffs with unresolved dependencies, are never applied, whichever layer they arrive on.
*   **G22: Only members connect, and signaling is private.** Signaling uses a room name and password derived from R2's vault secret. Every connection starts with a signed challenge, and a peer that fails it is disconnected before any data is sent. R2's Remove rotates the vault secret, so the room changes automatically, and remaining members need no action.
*   **G23: Seconds through the bucket when direct connection fails.** With `doorbell` on, collaborators who cannot connect directly (for example, both behind carrier NAT) see each other's edits **2–5 s** after the author stops typing, through the bucket, while the write budget (§10) allows. With `doorbell` off, R1/R2 timing applies.
*   **G24: Live edits to shared notes reach the backup (bucket vaults).** An edit that reached another member live, for a note that member had fetched or saw created live, but did not reach the bucket, is uploaded by that member after 15 minutes plus a random 0–5 minutes (configurable), with the author's original signature records, credited to the author. Excluded: live-only vaults (no bucket), edits to notes no live receiver had fetched, and records of a removed author above its cutoff (§6). Harness exit: kill the author right after a live send, and the edit reaches the bucket and every device.
*   **G25: Stay within the free tier.** R3's extra bucket traffic (shorter write delays and rescue batches; doorbell fetches replace poll downloads one for one, and doorbell heartbeats go to Nostr, not the bucket) stays inside the B2 free daily limits for the R2 reference setup (3 devices). Request counters per class are shown, with a warning before a limit is reached.
*   **G26: Connection state is visible.** Each peer shows Direct, LAN, Via backup (slower), or a named failure reason (no route, bad proof, not a member, relay unreachable). The status bar shows whether the vault is live.
*   **G27: Mobile stays stable.** On mobile, the number of simultaneous live connections is capped. Connections resume after the app returns from the background. Verifying one live message takes < 16 ms on the reference phone (measured in the M8 spike), and join verification runs in slices that yield to the editor between docs.

## Non-Goals

*   **Encrypted readable mirror, hidden object names/sizes, and DTLS fingerprint binding.** Phase 2. (Bucket encryption and data epoch keys are in R2, D16.) In R3, a member device acting as a malicious relay can interfere with WebRTC signaling between other members. Outside relays cannot, because signaling is encrypted with the vault secret.
*   **A hosted TURN server.** Users who want seconds behind strict NATs can add their own TURN server through `iceServersJSON` (brief decision 3). The plugin ships none.
*   **MQTT signaling.** Archived permanently (R1 D9).
*   **Faster bucket polling.** Seconds come from the live layer and the doorbell, never from polling the bucket faster (brief decision 2).
*   **Per-folder permissions, agent identities, headless runner.** Unchanged from R2.
*   **Changing what a member can do.** R3 adds transports. It does not add roles, permissions, or trust beyond R2.
*   **Recovery and long-offline survival for live-only vaults.** Live-only vaults (§9) support neither recovery-key restore nor a device rejoining after more than 30 days offline across a rotation.
*   **Snapshot signature sidecars.** Owner snapshots carry no signature records in R3 (see Future Improvements).

## Open Questions

*   **Canonical op encoding and verification cost (M8 spike, blocking).** Check that `exportJsonInIdSpan` (or `exportJsonUpdates` limited to one peer range) on `loro-crdt@^1.21.1` gives the same JSON for the same ID range on every device, whatever the import order. Check that `export({ mode: 'updates-in-range', spans })` exports exactly the requested spans. Pin the normalizer (§3) against a test corpus committed to the repo. Benchmark on the reference phone: `canonicalOps` per record, a shadow-doc import of a 300 ms live message, and `doc.fork()` on a 1 MB note. If per-range JSON is not stable, fall back to Alternative AW (signed envelopes) before M8 continues.
*   **Trystero Nostr strategy (M8 spike).** Confirm which current `trystero` version has the Nostr strategy, that its `password` option encrypts offers and answers, that relay URLs can be configured, and how its chunking limits data-channel messages.
*   **Relay behaviour for ephemeral events (M9 spike).** For the default relay list: whether they accept ephemeral kinds (20000–29999) from fresh keys without proof-of-work, their maximum event rate per key, and how fast they forward. Results set the default relay list and the heartbeat interval.

## Key Decisions

R3 decisions continue the numbering (R1 owns D1–D12, R2 owns D13–D24).

| # | Decision |
|---|---|
| D25 | Scope of this doc is R3 (M8–M9). The vault secret lives in R2 (R2 D16); R3 only derives signaling/doorbell keys from it and adds live-only bundle delivery. |
| D26 | **Live-only vaults are supported.** A vault can be created without a bucket. Its member log, invites, approvals, and vault secret travel over live sessions, and attachments use the restored transfer code. No backup, no offline sync, no owner snapshots, no cleanup, no recovery key. |
| D27 | **A removed device's live records above its cutoff are accepted only when an accepted record from a current member, in the same diff or batch, depends on them.** The member's signed `deps` frontier is the evidence; no separate vouch exists. Records that a member held but has not built on are not accepted elsewhere. Those devices diverge until the member edits that note again (its new edit then depends on them) or never, if it does not. This complements R2's bucket-level integer adoption (`adopts`, R2 §4). |
| D28 | **The short write delay runs inside the account-wide download budget:** 2 s after the last edit, at most 10 s during continuous typing, while the account's Class B estimate from heartbeats stays under 80% of `classBDailyCap`; with no heartbeat data, a static per-device share applies (§10). Otherwise R1's 10 s / 60 s. |
| D29 | **Author signature records carried with plain Loro diffs.** A record covers one `(doc, peer, counter range)` and the hash of its canonical op encoding. Live flushes produce short-lived 300 ms records; each bucket batch (or, in live-only vaults, a doc switch, 60 s idle, or 10 minutes of typing) coalesces them into one record per `(doc, peer)` that replaces them. Any member verifies any range no matter who forwarded it. |
| D30 | **Signature records travel with ops on live diffs, batch parts (from R3 on), and rescue parts.** Ops with no record (written before R3, or only available inside an owner snapshot) are fetched only from the bucket, never forwarded live. |
| D31 | **Presence and editor cursors are in R3.** They are ephemeral, sent only over authenticated sessions, never stored, and never sent over Nostr. |
| D32 | **Doorbell: a fresh Nostr key per session, with content encrypted under a key derived from the vault secret.** |
| D33 | **Live payloads go only to peers that have the doc.** A session sends `live` for a doc only to peers whose `have` lists it (`vaultDoc` always). A doc whose creation arrives live counts as fetched on the receiver, because it has no bucket content to download. **Live-only vaults always keep a full copy.** |
| D34 | **Vault-secret epochs are defined by R2** (`secret-epoch` entries, R2 §3 rule 5: concurrent epochs resolve by lowest hash). R3 adds no member-log op. The room follows the current epoch, so every device ends in the same room. |
| D35 | **Only the owner device that created a live-only invite approves it.** The invite lives on that device; it is not gossiped to other owners. Joining needs that device online at the same time as the invitee. |
| D36 | R3 writes `formatVersion: 2` with `minReaderVersion: 1` (R2 is format 1, R2 D24). Per-part `records` and `rescueOf` live in a trailing msgpack `BatchPartMeta[]` block inside the encrypted batch payload (pointed to by optional header fields `metaOffset` and `metaLength`), so R2 devices ignore those header fields and slice `header.parts` unchanged. R2 devices quarantine batches that carry rescued parts as `foreign-peer` until updated, rather than entering read-only mode. |
| D37 | Transports: the internet uses Trystero's Nostr strategy, and the LAN uses the restored local server. Both carry one session protocol over one multi-room transport each. MQTT stays archived (R1 D9). |

## Critical User Journeys (CUJs)

### CUJ 14: Co-editing within seconds over the internet

*   **Given:** The owner (desktop, home Wi-Fi) and Bob (laptop, office network) are members of a bucket vault. Both have `Plan.md` open, and their networks allow a direct WebRTC connection.
*   **When:** Bob types a sentence.
*   **Then:** The sentence appears on the owner's screen in under 5 s, with Bob's cursor and name next to it. The peer list shows `"Bob (laptop) · Direct"`. Within about a minute the same edit also reaches the bucket (R1 cadence). The owner's device applies it once.

### CUJ 15: LAN sync with no internet

*   **Given:** Desktop and phone of one person, on the same Wi-Fi, with the internet down.
*   **When:** The user edits a note on the phone.
*   **Then:** The desktop shows the edit within seconds through the local server. The peer list shows `"Phone · LAN"`. When the internet returns, the bucket catches up (the phone uploads its own changes as usual).

### CUJ 16: Both collaborators behind carrier NAT

*   **Given:** The owner and Bob are both on mobile data, so WebRTC cannot connect. `doorbell` is on.
*   **When:** Bob edits `Plan.md`.
*   **Then:** Bob's device sees the owner online (heartbeat) with no direct session, so it uses the short write delay. Two seconds after Bob stops typing, his batch is written and the doorbell rings. The owner's device fetches that one file and shows the edit 2–5 s after Bob stopped. The peer list shows `"Bob · Via backup (slower)"`.

### CUJ 17: Phone killed right after a live send

*   **Given:** Phone and desktop are connected directly, and both have the note open. The phone's next bucket upload is 8 s away.
*   **When:** The user types a paragraph on the phone (it reaches the desktop live), and iOS kills the app and the phone stays off for a week.
*   **Then:** After 15–20 minutes the desktop relists the phone's prefix, sees the paragraph is not there, and uploads a batch whose rescued part contains the paragraph's diff and the phone's original signature records. Every device credits the paragraph to the phone. When the phone returns and uploads its own outbox, Loro ignores the duplicate.

### CUJ 18: Live-only vault for two people on the same LAN

*   **Given:** Two laptops on one office network, no cloud account.
*   **When:** Alice clicks `"Create live-only vault"`, then `"Invite person"` for Carol, and Carol scans the QR while Alice's Obsidian is open.
*   **Then:** Carol's device pins `genesisHash` from the QR and joins the invite room. Alice sees `"Carol's laptop wants to join. Fingerprint …"` and approves. Carol's device receives the member log and sealed key ring over the session and downloads the full vault (with attachments) from Alice. From then on they sync whenever both are online. The Sync tab says `"Live-only: no backup"`.

### CUJ 19: Removing someone also closes live access

*   **Given:** Bob is an editor in a bucket vault and knows the current signaling room.
*   **When:** The owner removes Bob (R2's Remove flow).
*   **Then:** The R2 steps already create a new vault-secret epoch for the remaining devices. Remaining devices move to the new room when they fold it, on their next poll or through any connected member. Bob's device can no longer find members through signaling. Any session Bob still had is closed when each member folds the `remove`. Any of Bob's edits that a current member already built on are accepted on every device, because that member's edit depends on them. Bob's edits that a member only held stay on that member's device.

---

## Technical Plan (Architecture)

### 1. Shape of the live layer

R3 adds a **session layer** in core (`src/core/live/`) and two **transports** as adapters. Transports only move bytes between two authenticated devices. All checks, merging, and storage stay in core.

```mermaid
flowchart TB
    subgraph Core["Core (src/core) - no obsidian imports"]
        SESS["live/session: handshake, gossip, catch-up, live stream"]
        SIGN["live/flusher: range signer + 300 ms live flush"]
        REC["live/records: canonicalize, verify-before-import, record store"]
        CRY["members/crypto (R2) + live derivations and bundles"]
        DB["live/doorbell + sync/write budget"]
        RES["live/rescue + live/dependency-rule"]
        PRE["live/presence: presence + cursors"]
        XFER["live/transfer: attachments (live-only vaults)"]
        SYNC["sync/ (R1-R2): poller, uploader, verifier, owner compactor"]
        ML["members/log (R2): member log"]
    end
    subgraph Adapters["Adapters"]
        NOS["network/nostr-transport (Trystero Nostr)"]
        LAN["network/lan-transport (local server)"]
        NC["network/nostr-client (doorbell events)"]
        CUR["obsidian/cursor-extension"]
    end
    NOS --> SESS
    LAN --> SESS
    SIGN --> SESS
    SIGN --> SYNC
    SESS --> REC
    REC --> SYNC
    SESS --> ML
    CRY --> NOS
    CRY --> DB
    DB --> NC
    NC --> DB
    DB --> SYNC
    SESS --> RES
    RES --> SYNC
    SESS --> PRE
    PRE --> CUR
    SESS --> XFER
```

**Data flow for a local edit (R3):** editor → disk bridge → doc commit (note doc or `vaultDoc`). (a) The R1 outbox stores the commit, unchanged. (b) One **range signer** (`RangeSigner` in `src/core/live/flusher.ts`) owns all record signing. Its `closePending(docId)` computes, for each of this device's peers (main and bridge), the counter range in `doc.version()` not yet covered by stored records, signs one record per range (§3), and stores it. Because pending ranges come from the doc's version and the record store, not from buffered bytes, a crash before a flush loses no record: the next start signs the gap. Three callers use it:

*   the **live flusher**, every 300 ms or on a doc switch, then sends `live { docId, bytes, records }` to sessions whose peer has the doc (D33);
*   the **uploader**, synchronously before packing a batch (after its own `incrementLastEdit` commit on `vaultDoc`), then `coalesce` re-signs one record per `(doc, peer)` covering the batch's span, which replaces the 300 ms records (D29);
*   **clean shutdown** (`SyncCore.stop()`, called by `bootstrapper.destroy()` on `onunload`, and `onAppBackground()` on mobile).

**Data flow for a remote live edit:** a session receives `live` or `diff` → `verifyDiffBeforeImport` (§3) on a shadow doc → the real doc imports it → records are stored → the disk bridge writes the file (R1). Payloads for docs this device has not fetched are dropped (D33); with interest-gated sending they are rare.

### 2. Signaling keys from the R2 vault secret (G22, D34)

*   **Secret, epochs, delivery, and rotation** are R2's (R2 D16, §3 rule 5, §6, §10): the key ring at `keys/secret/<epoch>/<recipient>` and in the grant, a new epoch on every Remove, and lowest-hash-wins on ties. R3 adds nothing to them in bucket vaults.
*   **Live-only vaults** have no bucket, so a `secret-bundle` message carries `{ epoch, sealed: Record<deviceId, bytes>, signer, sig }`. Each `sealed` entry is the serialized R2 `KeyRing` sealed with R2 `seal` using R2's 3-argument `sealAad(vaultId, deviceId, \`live-secret-bundle:${epoch}\`)` (`utf8(vaultId) ‖ 0x00 ‖ utf8(deviceId) ‖ 0x00 ‖ utf8("live-secret-bundle:" + String(epoch))`, ASCII decimal `epoch`). `sig` is Ed25519 by an **owner** device over `"op2p-bundle-v1" ‖ msgpack({ vaultId, epoch, sealed, signer }, keys sorted)`, so a non-owner forwarder cannot swap entries. Bundles are gossiped over sessions and stored locally, and each device opens its own entry. `"Create live-only vault"` creates epoch 1 with `buildEpoch` (split out of R2's `createEpoch`, item 10), and R2's `removeMember` creates the next one; the only difference is delivery by bundle instead of `keys/secret/`.
*   **Derived keys** (`deriveLive(secret, vaultId, epoch)`, HKDF-SHA256 with `salt = utf8(vaultId)`, 32-byte output unless noted), added to `src/core/members/crypto.ts` next to R2's `dataKey`:
    *   `roomId = base32lower(HKDF(secret, "op2p-room" ‖ u32be(epoch)))[0..26]` (RFC 4648 alphabet, no padding);
    *   `signalPassword = base64url(HKDF(secret, "op2p-signal" ‖ u32be(epoch)))` (no padding; a string, as Trystero's `password` expects);
    *   `doorbellKey = HKDF(secret, "op2p-doorbell" ‖ u32be(epoch))`;
    *   `doorbellTag = hex(HKDF(secret, "op2p-doorbell-tag" ‖ u32be(epoch), 16 bytes))` (32 hex chars).
*   **Old room after rotation:** devices move to the new room when they fold the new epoch, and store `LocalStore('meta', 'handover') = { oldEpoch, until }` with `until` = fold time + 30 days. Until then they also join the old room in **handover mode**: they only answer `member-heads` and `secret-request` from devices that pass the challenge and are still active members, then close with `bye { reason: 'handover-done' }`. (This is the brief's rotation rule, §R step 4: updated devices help lagging members catch up to the new epoch.)

### 3. Signature records (G21, D29, D30)

**Record:**

```text
SigRecord = {
  v: 1, canon: 1,               // record and canonicalizer versions
  deviceId, docId,
  peer: string,                 // u64 decimal
  start: number, end: number,   // counter range [start, end) of `peer` in `docId`
  deps: string[],               // frontier the range was built on ("counter@peer"), sorted
  opsHash: Uint8Array(32),      // sha256(canonicalOps(doc, peer, start, end))
  bridgeK?: number,             // when `peer` is a bridge peer (1 <= k <= 4096, R2 D18)
  createdAt: number,
  sig: Uint8Array(64)           // Ed25519 over "op2p-rec-v1" ‖ msgpack(all fields except sig, keys sorted)
}
recordHash(r) = hex(sha256("op2p-rech-v1" ‖ msgpack(r including sig, keys sorted)))
```

`deps` is the union of the `deps` of the changes in the range, with IDs inside the range removed, reduced to a frontier.

**Canonical encoding** (`canonicalOps`, version `canon: 1`): take Loro's JSON for exactly the ID range (`exportJsonInIdSpan({ peer, counter: start, length: end - start })`); rewrite every field the Loro JSON schema defines as a peer index or `counter@peer` ID to use a peer table sorted by ascending u64 value; drop the change metadata fields the spike lists as import-order dependent; sort object keys; encode numbers in their shortest form; and serialize as UTF-8 JSON. The exact rewritten and dropped field lists are pinned in the spike doc (item 1) and tested against the committed corpus before `canonical.ts` is written. A future `canon: 2` would sit beside it, never replace it.

**Signing** (author): only the `RangeSigner` (§1) signs. Ranges never span two closes. **Coalescing:** when the uploader packs a batch, `coalesce(docId, peer, [s, e))` re-signs one record over the contiguous range this batch carries for that peer, and deletes the subsumed 300 ms records from the record store. The coalesced record goes into the batch part and is also sent live as a records-only `live` so peers replace their 300 ms copies. In live-only vaults, the flusher coalesces on a doc switch, after 60 s idle, or every 10 minutes of continuous typing. Genesis ranges are not signed (verified by content, R2 D18).

**Verify before import** (`verifyDiffBeforeImport(shadow, docId, bytes, records, memberState, recordStore)`; mutates only `shadow`, never the real doc or `recordStore`; the caller imports):

The **shadow** is a verification copy of the real doc: the session manager keeps a bounded LRU of 2 shadow `LoroDoc`s (the open notes), forked once from the real doc and fed every local and accepted remote update. Other docs use `doc.fork()` per message. After any failed verification the shadow is discarded and re-forked.

1.  `before = shadow.version()`. `status = shadow.import(bytes)`. If `status.pending` is non-empty, reject (`pending-deps`): ops whose dependencies are missing never reach the real doc. Then `added = shadow.version() − before`, as `(peer, start, end)` ranges, and every `(peer, range)` in `decodeImportBlobMeta(bytes)` must lie in `added` or `before`.
2.  Every added range must be fully covered by records (or be a genesis range that passes R2's content check). Ranges that are only partly covered → reject the whole diff (`uncovered-range`).
3.  For each record:
    *   the signature is valid (`bad-signature`);
    *   the signer `deviceId` is in `memberState.activeDevices` (`unknown-device`), or is removed and the record passes the dependency rule (§6) (`removed`);
    *   `peer` belongs to the signer (`deriveMainPeer(publicKey)`, or `bridgePeer(publicKey, bridgeK)` with `1 <= bridgeK <= 4096`, per R2 §4) (`foreign-peer`);
    *   `canonicalOps(shadow, peer, start, end)` hashes to `opsHash`, and `deps` equals the deps computed from the shadow's changes for that range (`ops-mismatch`);
    *   `canon` is supported (`unsupported-canon`).
4.  All pass → `{ ok: true, records }`; the caller runs `doc.import(bytes)` and `recordStore.put(records)`. Otherwise nothing is imported. Bucket objects go to the R2 quarantine with the reason. Live payloads are dropped and counted in diagnostics; on `pending-deps` the session re-sends `have` for that doc so `diff` catch-up fills the gap. In bucket vaults, the bucket path later delivers the ops in a batch that passes.

A records-only `live` (coalesced record) is verified with steps 3 on the already-imported range; on success it replaces the records it subsumes.

**Storage:** a new `LocalStore` store `'sigs'`, **one key per doc** (`docId`), value `StoredRecord[]` sorted by `(peer, start)`, where `StoredRecord = SigRecord & { src: 'live' | 'bucket' }`. `src` becomes `'bucket'` when the record arrives in, or is confirmed by, an accepted bucket batch. `rangesFor(docId)` is one `get`. Writes per doc are serialized. About 150 bytes per record.

**Bucket batches from R3** keep `BatchPart` as `{ docId, offset, length }` in the plaintext `EnvelopeHeader.parts` and append a msgpack-encoded `BatchPartMeta[]` (`type BatchPartMeta = { records?: SigRecord[]; rescueOf?: string }`, indexed parallel to `header.parts`) at the end of the batch payload before R2 encryption, pointed to by optional `EnvelopeHeader` integers `metaOffset` and `metaLength`. Because `[metaOffset, metaOffset + metaLength)` sits inside R2's encrypted payload after the last `part.offset + part.length`, `records` and `rescueOf` share R2's `dataKey` encryption while R2 readers (`minReaderVersion: 1`) ignore `metaOffset`/`metaLength` and slice `plaintext.subarray(part.offset, part.offset + part.length)` unchanged. Every non-genesis range in an R3 part carries its coalesced records in `BatchPartMeta.records`. Owner snapshots carry no records (Non-Goals); ranges compacted into a snapshot are therefore bucket-only (D30).

**Batch part verification (multi-part grouping and unfetched notes):** within a batch, all parts sharing a `docId` are grouped and verified together (`extraParts` for removed dependencies precede the signer's own part for that `docId`). Any `rescueOf: R` part must have 100% of its `decodeImportBlobMeta(bytes)` ranges covered by `SigRecord`s signed by `R`; if `R` is removed and the `docId` group does not admit it under §6, that `rescueOf: R` part is skipped (`rescue-part-dropped`) without quarantining the batch (§7). Non-rescue parts enforce R2's signer-peer check on any unrecorded pre-R3 ops.

*   **Fetched docs (`vaultDoc` and fetched notes):** all surviving parts in the `docId` group are imported in batch order into one shadow fork of the local `LoroDoc` and checked with steps 1–3 (`status.pending` empty, coverage, signatures, membership / `acceptRemovedRecords` across the group's `removedRecords` and `memberRecords`, peer ownership, `canonicalOps` / `opsHash`, and `deps`). On pass, the caller imports the surviving parts into the real doc, stores their records with `src: 'bucket'`, and crosses off covered `unconfirmed` rescue spans.
*   **Unfetched notes at poll time (`keepFullCopy: false`):** no local `LoroDoc` exists yet, so importing a delta into an empty doc would fail `status.pending`. At poll time, the reader runs stateless checks on the group (`canon` support, Ed25519 signatures, signer membership, peer ownership, R2's signer-peer check on non-rescue parts, and 100% `decodeImportBlobMeta` range coverage on `rescueOf` parts, skipping standalone removed-author `rescueOf` parts) and indexes `(deviceId, seq)` in `docBatches` without importing Loro bytes. When `ContentFetcher` later fetches the note (loading any base owner snapshot first, then replaying post-snapshot batches in order), it runs full shadow verification (steps 1–3) on each batch's `docId` group against the reconstructed `LoroDoc`, quarantining any batch that fails at fetch time and storing `src: 'bucket'` records for those that pass. `"Free up space"` skips notes that still have pending `unconfirmed` spans, so rescue cross-off always runs on fetched docs.

### 4. Session protocol (G20, G21, G22)

One protocol over any reliable, ordered byte channel. Messages are msgpack `{ t: string, ...fields }`, at most 16 KB per message. Larger payloads are split as `{ t: 'part', id, i, n, bytes }`; a reassembled message is at most 8 MB, at most 4 messages per session are in reassembly at once, and an incomplete one is dropped after 30 s. Violations close the session with `bye { reason: 'protocol' }`.

| Message | Purpose |
|---|---|
| `hello { mode: 'member', vaultId, epoch, deviceId, publicKey, nonce(32), pluginVersion, formatVersion }` | Opens a member session. `epoch` is the sender's current epoch. |
| `hello { mode: 'invite', vaultId, inviteId, deviceId, publicKey, deviceName, nonce(32), pluginVersion, formatVersion, proof }` | Opens an invite session (§9). `proof = ed25519.sign("op2p-invite-v1" ‖ lp(vaultId) ‖ lp(inviteId) ‖ publicKey, T)`. No `epoch`. |
| `prove { sig }` | Ed25519 by the device key over `"op2p-hello-v1" ‖ lp(vaultId) ‖ lp(mode) ‖ u32be(myEpoch) ‖ u32be(theirEpoch) ‖ theirNonce ‖ myNonce ‖ lp(myDeviceId) ‖ lp(theirDeviceId)`, where `lp(s)` = u16be byte length ‖ UTF-8 bytes and epochs are 0 in invite mode. Member mode: each side checks the other is in `activeDevices` of its own folded state. Invite mode: see §9. Epoch mismatch is allowed (handled after `prove`). On failure: `bye { reason: 'not-member' \| 'bad-proof' }` and close. **No other message is accepted before both `prove` checks pass.** |
| `member-heads { heads }` / `member-entries { entries }` | Member-log gossip (R2 entries, envelopes unchanged). Runs first after `prove`, so removals spread at once. |
| `secret-request { epoch }` / `secret-bundle { epoch, sealed?, signer?, sig?, r2Envelope? }` | Key-ring handover (§2). Live-only vaults answer `secret-request` with the stored owner-signed `{ epoch, sealed, signer, sig }` bundle (§2); bucket vaults answer with `{ epoch, r2Envelope }` carrying the requester's raw owner-signed R2 `keys/secret/<epoch>/<requesterDeviceId>` object fetched from `ObjectStore` (verified with R2's `sealed-key` verifier and `sealAad(vaultId, deviceId, 'key-ring')`, so non-owner members in handover mode can serve it). |
| `have { docs: Record<docId, bytes>, dropped?: docId[] }` | Catch-up summary: Loro `VersionVector.encode()` per fetched doc (every doc in live-only vaults). Sent on connect and again for one doc when this device fetches it, sees it created by a live `vaultDoc` op (`docs`), or evicts it (`dropped`). It is also the interest list for `live` (D33). |
| `diff { docId, bytes, records }` | Missing recorded ranges plus genesis ranges, exported with `export({ mode: 'updates-in-range', spans })` on record boundaries. In bucket vaults, ranges without records are skipped (D30). |
| `live { docId, bytes?, records }` | New local commits (§1), or records-only after coalescing (§3). |
| `presence { displayName, color, activeDocId?, typing, lanAddrs?: string[] }` / `cursor { docId, anchor, head }` | Ephemeral (§8). Desktop senders with `lanEnabled` include their non-internal IPv4 `ip:port` endpoints in `lanAddrs` for mobile LAN caching (§5). `cursor { docId, anchor: null }` clears the sender's cursor in that doc. |
| `blob-have { hashes }`, `blob-request { hash, fromChunk }`, `blob-chunk { hash, i, n, bytes }` | Attachment transfer, live-only vaults only (§9). |
| `bye { reason }` | Clean close, with a reason shown in the peer list. |

**On connect (member mode):** `hello`/`prove` → `member-heads` → epoch check: if epochs differ, the side behind sends `secret-request` for the newer epoch after folding the gossiped log, and closes with `bye { reason: 'not-member' }` if that log removes it → `have` → `diff`s both ways → `live` stream plus presence. Handover-mode sessions (§2) stop after the epoch step. **One session per peer device:** if LAN and WebRTC both connect to the same device, keep LAN; if two sessions of the same kind connect (glare), keep the one opened by the device with the lower `deviceId`.

**Backpressure:** if a session's send queue exceeds 2 MB, pause `diff` sending for it and keep `live` flowing.

### 5. Transports (G20, G26, G27, D37)

*   **`PeerTransport` port:** transport lifecycle `start()` / `stop()` (one Nostr relay pool or one LAN server per transport), room lifecycle `joinRoom(room: { id, password })` / `leaveRoom(roomId)`, and `onConnection(cb)`. `PeerConn { kind: 'direct' | 'lan'; roomId; send(bytes); onMessage(cb); onClose(cb); close(reason) }`. The session manager joins the current vault room, the old room during handover (§2), and an invite room (§9) on one transport, and applies per-room policy by `roomId`.
*   **Internet (`nostr-transport.ts`):** Trystero's Nostr strategy with `appId: 'op2p'`, `roomId`, `password: signalPassword`, relay URLs from the `nostrRelays` setting (default list fixed by the spike), and ICE servers from `iceServersJSON` (empty or invalid → the default public STUN list from the spike doc, with a notice when invalid). Rewritten from the archived `trystero-adapter.ts`.
*   **LAN (`lan-transport.ts`):** the archived `local-server.service.ts`, `lan-discovery.service.ts`, and `local-network-host-election.service.ts` rebuilt under `src/adapters/network/lan/`, carrying `PeerConn` bytes over binary WebSockets (`DEFAULT_LAN_PORT = 41239`, configurable via `lanPort`).
    *   *Desktop (host + client):* binds a `ws` `WebSocketServer` on `0.0.0.0:lanPort` (if `EADDRINUSE`, runs client-only and dials `127.0.0.1:lanPort`) and broadcasts a UDP multicast beacon every 2 s on `224.0.0.114:41238`: JSON `{ type: 'op2p-lan-v1', instanceId, port, rooms: string[] }`, announcing every joined `roomId` (vault, handover, invite) and nothing else. When two desktop hosts discover a shared `roomId`, only the higher `instanceId` opens an outbound WebSocket to `ws://<peerIp>:<peerPort>`.
    *   *Mobile (client-only):* never loads `ws` or `dgram`; dials browser `WebSocket` connections to `lanHost` (optional `"ip"` or `"ip:port"` setting, defaulting to `lanPort`) and to cached endpoints in `LocalStore('meta', 'knownLanHosts')` (up to 8 `ip:port` entries learned from authenticated desktop `presence.lanAddrs` or prior LAN sessions). Desktop displays its detected `ip:lanPort` in the Live settings section for first-time offline entry.
    *   *WebSocket binary framing:* every frame is msgpack (`maxPayload: 128 KB`). Clients (and the host internally) register per room with `{ t: 'lan-join', connId, roomId, token }` (random 16-byte hex `connId`; `token = sha256(utf8("op2p-lan-auth-v1") ‖ utf8(roomId) ‖ utf8(password))` proves the room password) and leave with `{ t: 'lan-leave', roomId }`. Whenever two participants on the server (host + client, or client A + client B) share `(roomId, token)`, the server pairs them with `{ t: 'lan-open', roomId, peerConnId }`, creating one `PeerConn` (`kind: 'lan'`, `roomId`) per `(roomId, peerConnId)`. `PeerConn.send(bytes)` sends `{ t: 'lan-data', roomId, from, to, bytes }` (up to 64 KB `bytes`), delivered locally to the host or forwarded between paired clients; `{ t: 'lan-close', roomId, from, to, reason }` closes that `PeerConn` without tearing down other rooms on the socket.
*   **Connection policy:** connect to every active member device seen in the room, up to `maxLivePeers` (default 8 on desktop, 3 on mobile), preferring owners and the person's own devices. At the cap, a higher-priority peer replaces the lowest-priority session with the oldest last `live` message. On `visibilitychange` to hidden on mobile, close all sessions and stop transports. On visible, restart and reconnect. Catch-up (`have`/`diff`) covers the gap.

### 6. Removal over the live layer: the dependency rule (D27)

*   R2's batch-level cutoff (`removed[deviceId].cutoff`) and integer batch adoption (`adopts`, R2 §4) stay, and already cover a removed device's batches that a member imported from the bucket. This rule covers records received **live**. A removed device's record is accepted directly **only** by a device that has not yet folded the `remove`.
*   **Rule.** After folding the `remove` for removed device R, a device accepts R's record `(peer, start, end)` only if the same diff or batch contains an accepted record from a current member whose signed `deps` covers it: `frontiersToVV(member.deps)[peer] >= end` (`frontiersToVV` is the Loro API that turns a frontier into a version vector), computed on the verification shadow. Step 3 of §3 has already checked the member's `deps` against its actual changes. Both records are imported together.
*   **Delivery.** A member whose records depend on R's ops sends R's ranges and records with its own. Over live, `exportRecordedSpans` includes them automatically, because the receiver lacks them. In bucket vaults, the uploader calls the `extraParts(docId, ownRecords)` hook that `live/` supplies (`sync/` does not import `live/`); the hook returns R's records with `src: 'live'` that the device's own records depend on, together with their exported bytes, which the uploader packs **before** its own part for `docId` with `BatchPartMeta { records, rescueOf: R }`. Records with `src: 'bucket'` already sit in R's accepted batches up to `effectiveCutoff[R]` and are not attached.
*   **Accepted divergence.** R's records that a member held but has not built on are not accepted elsewhere. That member keeps R's text, and the others do not, until the member next edits that note. Its new edit then depends on R's ops, and the rule applies. Diagnostics count `"edits from removed devices held only here"`.
*   A member cannot forge R's signature, so the rule can only admit real edits by R that a member actually imported before folding the removal.

### 7. Orphan rescue (G24, brief E2)

*   **Unconfirmed list** (`LocalStore('meta', 'unconfirmed')`, value `Array<{ docId, author, peer, start, end, receivedAt, rescueAt }>`, `rescueAt` = `receivedAt` + `rescueDelayMinutes` + random 0–5 minutes): every non-genesis record received **live** from another device for a bucket vault. An entry is crossed off when **any** accepted bucket batch (the author's own or another device's rescue) carries records covering its span, so one rescue confirms it on every device.
*   **Rescue:** a timer every minute takes entries past `rescueAt`, while online with bucket access, and relists the author's prefix (one Class C `list` per author per attempt). If the span is still uncovered, it loads the doc (from `NoteStore` if evicted), exports the ranges, and writes a normal batch under its own prefix `updates/<myDeviceId>/<seq>` with one part per doc whose `BatchPartMeta` sets `rescueOf: authorDeviceId` and `records`, holding the diff for exactly those ranges and the author's records. The random delay spreads receivers out; if two still rescue the same span, Loro ignores the duplicate.
*   **Readers:** the outer envelope is checked (the rescuer is an active member). A part whose `BatchPartMeta` sets `rescueOf` must be **100% covered** by records signed by `rescueOf` (no unrecorded ops); each record is checked against its author (§3, step 3). Non-rescue parts keep R2's signer-peer check. History credits the author.
*   **Removed author:** if a `rescueOf` part fails **only** because its author is removed and the dependency rule does not admit it, the reader skips that part (diagnostics `rescue-part-dropped`), accepts the rest of the batch, and advances `contiguousAcceptedSeq[rescuer]`. The rescuer's prefix is never quarantined for this. Any other failure of a rescue part quarantines the batch as in R2.
*   Records of an author above its removal cutoff are never rescued by the timer. They travel only under the dependency rule (§6). Live-only vaults: rescue is off.

### 8. Presence and cursors (D31)

*   `presence` is sent on connect, every 15 s, and on change: display name and colour from the R2 person, the active doc ID (only for docs the receiver can see; names are resolved locally), whether the user is typing, and (on desktop when `lanEnabled` is on) `lanAddrs` for mobile LAN endpoint caching (§5).
*   `cursor` is sent when the selection changes, throttled to 100 ms, only for docs the receiver has (`have`): `anchor` and `head` as encoded Loro cursors (`LoroText.getCursor(pos)`), resolved on the receiver with `getCursorPos`. Closing a note sends a clear.
*   Rendering: the rebuilt `cursor-extension.ts` (CodeMirror decorations: a coloured caret plus a name label that fades after 3 s idle). It is wired through optional `EditorPort` methods in the Obsidian adapter.
*   Nothing is stored or sent over the doorbell. Settings `sharePresence` (default on) and `showCursors` (default on).

### 9. Live-only vaults (D26, D33, D35)

*   **Creation:** `"Create live-only vault"` generates `vaultId`, writes the genesis member entry (R2 `createVault` without an `ObjectStore`), pins `genesisHash`, creates secret epoch 1 (R2's epoch builder, delivered as a bundle), and turns on `keepFullCopy` permanently. No recovery key is offered (R2's recovery reads the bucket).
*   **Member log:** R2 `MemberLogStore` keeps the local copy in `LocalStore`. Sessions gossip it (§4) through `ingestGossip` (item 11). Fold rules and `genesisHash` pinning are unchanged.
*   **Invite:** the QR carries `{ v: 2, type: 'live-invite', vaultId, genesisHash, inviteId, token: T /* Ed25519 seed, R2 §7 */, inviteRoomKey (32 bytes), ownerDeviceKey, expiresAt, relays }`. The creating owner device stores `{ inviteId, tokenPublicKey, inviteRoomKey, role, person, expiresAt }` in `SecureStore` under `SECURE_KEY_LIVE_INVITES` (keeping `inviteRoomKey` out of IndexedDB as R2 D23 requires), pruned at expiry or immediately upon approval, and joins the invite room (`roomId = base32lower(HKDF(inviteRoomKey, "op2p-invite-room"))[0..26]`, `password = base64url(HKDF(inviteRoomKey, "op2p-invite-signal"))`) while Obsidian is open. The invitee pins `genesisHash`, joins the same room, and sends `hello { mode: 'invite', … }` (§4).
    *   The owner checks `proof` against `tokenPublicKey`, that the invite is unexpired and still present in `SECURE_KEY_LIVE_INVITES` (unused), and the invitee's `prove` against its `publicKey`.
    *   The invitee checks the owner's `prove` against `ownerDeviceKey` from the QR.
    *   The owner approves in the R2 modal (showing `deviceName` and the key fingerprint), deletes `inviteId` from `SECURE_KEY_LIVE_INVITES` (under D35 only this device holds it), appends R2's standard `add` entry (no `MemberOp` schema change, D34), sends `member-entries` and a `secret-bundle` sealed to the new device, and both leave the invite room.
    *   The new device verifies the member log against `genesisHash`, checks that `ownerDeviceKey` is an active owner device in it, opens the bundle, joins the vault room, and catches up (`have`/`diff` for every doc, plus attachments).
*   **Attachments:** `live/transfer.ts`, rebuilt from the archived `file-transfer.service.ts`, `chunk-engine.service.ts`, and `asset-prober.service.ts` on top of the session. 64 KB chunks, resume by chunk index, verified against `blobHash` (sha256), stored under R1's blob path on disk. On mobile: one transfer at a time, files over 50 MB skipped with a notice (brief §B).
*   **Removal:** the `remove` and the new `secret-epoch` are gossiped. The owner sends a `secret-bundle` for the new epoch to every connected member, and members forward it (it is sealed per device and owner-signed).
*   **Not available:** backup, offline sync, owner snapshots, cleanup, `"Check bucket"`, recovery-key restore, and rejoining after more than 30 days offline across a rotation (the device has no bucket to read the new epoch from, and the old room is gone; it must be removed and invited again). The Sync tab shows `"Live-only: no backup. Edits reach other devices only while both are online."`

### 10. Doorbell and write budget (G23, G25, D28, D32)

*   **Nostr client** (`nostr-client.ts`): `nostr-tools` for event signing and a relay pool. It holds a fresh secp256k1 key for each app session.
*   **Event:** ephemeral kind `25050`, tags `[["t", doorbellTag]]`. The content is base64 of `nonce(24) ‖ XChaCha20-Poly1305(doorbellKey, msgpack(Ring), aad = utf8("op2p-ring-v1") ‖ utf8(doorbellTag))`, where `Ring = { vaultId, epoch, deviceId, kind: 'batch' | 'manifest' | 'member' | 'heartbeat', key?, seq?, at, b?, c?, sig }` and `sig` = Ed25519 by the device key over `"op2p-ring-v1" ‖ msgpack(all fields except sig, keys sorted)`. `b`/`c` are the sender's Class B/C counts for today (heartbeats only).
*   **Publish:** after every successful bucket write of a batch, manifest, or member entry, and a `heartbeat` every 5 minutes while in the foreground.
*   **Subscribe:** filter `{ kinds: [25050], "#t": [doorbellTag], since: now − 60 }`. On a ring, the device decrypts it and drops it unless: `sig` is valid, `deviceId` is an active member (`activeOwner` when `kind === 'manifest'`), `vaultId`/`epoch` match, `at` is within ±5 minutes of local time, the ring is not its own, `key` matches the per-kind bucket path (`${vaultId}/updates/${deviceId}/` + 12-digit `seq` for `'batch'`; `${vaultId}/snapshots/manifest/${deviceId}/` + 12 digits for `'manifest'`; `${vaultId}/members/log/` + `^\d{12}-[0-9a-f]{16}$` for `'member'`, which carries no `deviceId` in the key; `key` absent for `'heartbeat'`), and no fetch for that sender happened in the last 2 s (in-memory `Map<deviceId, lastFetchAt>`). For `'batch'` or `'manifest'` it calls `poller.fetchKey(key)`; for `'member'` it calls `memberLogStore.fetchKey(key)`. The 90 s poll stays as the backstop and catches anything dropped.
*   **Peer state `"Via backup"`:** an active member device whose heartbeat arrived in the last 10 minutes but which has no session.
*   **Short write delay:** the uploader uses 2 s idle / 10 s max **only if** (a) `doorbell` is on, (b) some member device is `"Via backup"`, and (c) the budget allows. With `D = memberState.activeDevices.size` (at least 2), each short write costs up to `D − 1` downloads.
    *   **Primary (heartbeats seen today):** `accountClassBToday + (D − 1) <= 0.8 × classBDailyCap`, where `accountClassBToday` = own `b` plus the latest `b` from each other device's heartbeat today.
    *   **Fallback (no heartbeat data today):** `ownShortWritesToday < floor(doorbellDownloadBudget / (D × (D − 1)))`, with `doorbellDownloadBudget` default 1,500.
    *   Otherwise R1's 10 s / 60 s. Counters reset at UTC midnight.

### 11. Request counters and connection state (G25, G26)

*   **Counting `ObjectStore` wrapper** (`sync/request-counter.ts`): counts per UTC day by class: A (`put`, `delete`), B (`get`, `head`), C (`list`), plus `shortA` (short-delay batch writes). Kept in `LocalStore('meta', 'usage') = { day: 'YYYY-MM-DD', a, b, c, shortA }`, reset when `day` changes. Heartbeats carry `{ b, c }`, so every device can show an account-wide estimate. Warning at 80% of `classBDailyCap` / `classCDailyCap` (default 2,500 each, editable for other providers).
*   **Peer list** in the Sync tab: each member device with name, person, and one state: `Direct` / `LAN` / `Via backup (slower)` / `Offline` / `Failed: <reason>` (`no route`, `not a member`, `bad proof`, `relay unreachable`), plus the active note from presence.
*   **Status bar:** `"Live · 2"` (sessions open), `"Backup only"`, or `"Live-only · 0 online"`.

### 12. Settings, format, and ports

*   **Settings (`settingsVersion: 2`; R2's schema counts as 1):** `liveEnabled: true`, `lanEnabled: true`, `lanPort: 41239`, `lanHost: ''`, `nostrRelays: string[]`, `iceServersJSON: ''`, `doorbell: true`, `doorbellDownloadBudget: 1500`, `rescueDelayMinutes: 15`, `maxLivePeers: 0` (0 = auto: 8 on desktop / 3 on mobile), `sharePresence: true`, `showCursors: true`, `classBDailyCap: 2500`, `classCDailyCap: 2500`, and `vaultMode: 'bucket' | 'live-only'` (fixed at creation).
*   **Format (D36):** `FORMAT_VERSION = 2`, `MIN_READER_VERSION = 1`. `BatchPart` stays `{ docId, offset, length }`; `EnvelopeHeader` gains optional `metaOffset?: number` and `metaLength?: number` pointing to a trailing msgpack `BatchPartMeta[]` (`{ records?: SigRecord[]; rescueOf?: string }`, parallel to `header.parts`) inside the encrypted batch payload. No new object kinds.
*   **Ports:** `PeerTransport` and `PeerConn` (§5); `DoorbellPort { publish(tag, content), subscribe(tag, cb) }` (M9). `StoreName` gains `'sigs'`. `EditorPort` gains optional `onSelectionChange?(cb)` and `renderRemoteCursors?(path, cursors)`. `SyncCorePorts.objectStore` becomes optional, and `SyncCorePorts` gains `transports?: PeerTransport[]` and `doorbell?: DoorbellPort`.

---

## Alternatives Considered

The system-wide alternatives are in [serverless-sync-r1.md](serverless-sync-r1.md) (A–V) and R2's decisions in [serverless-sync-r2.md](serverless-sync-r2.md) (W–AT). This section covers decisions specific to R3, starting at AU.

### Vault modes and attachments

#### Alternative AU: Bucket required, with the live layer only speeding things up (instead of D26)

*   **Pros:** No `live/transfer.ts`, no live-only invite flow, no `secret-bundle`, and `ObjectStore` stays required in `SyncCore`. Membership has one source of truth. Every live edit is also backed up.
*   **Cons:** Users without a cloud account cannot use the plugin at all. Brief decision 20 (attachments over the live layer when there is no bucket) never applies.
*   **Reason for Rejection:** LAN-only and no-cloud use is a target of the brief (decision 20); requiring a bucket excludes those users entirely.

#### Alternative AV: Bucket required, with attachments also travelling between connected peers

*   **Pros:** Faster attachment transfer on a LAN, with no new membership paths.
*   **Cons:** Reverses brief decision 20 ("bucket only when a bucket is set up") for bucket vaults. Two attachment paths to test in the same vault.
*   **Reason for Rejection:** It still excludes no-cloud users (as AU) while adding a second attachment path to bucket vaults. Live-only vaults serve no-cloud users, and bucket vaults keep attachments bucket-only.

### Catch-up and authorship

#### Alternative AW: Exchange the original signed envelopes (instead of D29)

*   **Pros:** Simple to verify (one signature per envelope), and needs no canonical op encoding.
*   **Cons:** Every device keeps a full payload copy of history in live-only vaults. A new device replays every envelope when it joins.
*   **Reason for Rejection:** Storage and join time grow with total history, with no way to merge envelopes. **Kept as the fallback** if the canonical-encoding spike fails (Open Questions).

#### Alternative AX: Bucket for catch-up, and live-only vaults trust diffs signed by the sender

*   **Pros:** Simplest and fastest catch-up. Storage stays bounded.
*   **Cons:** In live-only vaults, a member can forge ops credited to others, or leave ops out, without anyone detecting it. The snapshot-trust problem from R2 comes back.
*   **Reason for Rejection:** Breaks G21: authorship must be verifiable by any member, whoever forwarded the ops.

#### Alternative AY: Restore the old peer protocol (`sync-orchestrator.ts`, `n-push`)

*   **Pros:** The code exists in git history.
*   **Cons:** Sends unsigned Loro diffs, bypassing R2's member and peer-proof checks. Tied to `secretKey`, leader election, and `n-reset` (which threw away history).
*   **Reason for Rejection:** Incompatible with G21 and with the R1 removals.

### Removal

#### Alternative AZ: Push the removal at once over live connections and accept the remaining risk (instead of D27)

*   **Pros:** Simple. The window shrinks to seconds for connected members.
*   **Cons:** Members that are offline or not connected still have the window, and any edit built on a removed device's ops in that window diverges permanently.
*   **Reason for Rejection:** Edits a member built on would diverge forever. D27 makes those edits converge and limits divergence to held-but-unused edits, which converge as soon as the holder edits the note again.

#### Alternative BA: Push the removal at once, plus the dependency rule

*   **Pros:** Smallest window and no divergence.
*   **Cons:** The most code. Both mechanisms need tests.
*   **Reason for Rejection:** Gossiping `member-heads` first in every session (§4) already spreads removals quickly to connected members, so a separate push adds code and tests for little gain.

### Bucket speed and cost

#### Alternative BB: Keep R1's 10 s / 60 s writes and let the doorbell remove only the poll wait (instead of D28)

*   **Pros:** No extra bucket cost. Simplest.
*   **Cons:** About 10–15 s through the bucket instead of 2–5 s.
*   **Reason for Rejection:** Misses G23 for collaborators behind carrier NAT, although the free tier has room for short writes at the reference setup.

#### Alternative BC: Carry small encrypted edits inside the doorbell event

*   **Pros:** About 1–3 s with no extra bucket requests.
*   **Cons:** Note content, although encrypted, passes through public relays, which reverses the high-level design's "note text never goes over Nostr". A leaked vault secret would expose recorded relay traffic. Relay size and rate limits vary.
*   **Reason for Rejection:** Note content must stay off public relays (high-level design).

#### Alternative BD: Poll the bucket every few seconds

*   **Pros:** No Nostr dependency for speed.
*   **Cons:** About 10,000 lists per device per day, far over free-tier limits (high-level design §5).
*   **Reason for Rejection:** At 3 s, one device uses about 4× the 2,500/day free Class C allowance, which breaks the \$0 constraint (brief decision 2).

### Doorbell privacy

#### Alternative BE: Nostr key derived from the device key (instead of D32)

*   **Pros:** A stable key is less likely to be throttled by relays.
*   **Cons:** Relays can link one device's activity over months and across secret rotations.
*   **Reason for Rejection:** Relays must not be able to profile a device.

#### Alternative BF: Plaintext doorbell content, tag derived from the vault ID

*   **Pros:** Least code, and it works without the vault secret.
*   **Cons:** The vault ID is not secret, so anyone who knows it, including a removed member, can watch activity.
*   **Reason for Rejection:** Activity timing would be visible to removed members and outsiders.

### Presence

#### Alternative BG: Presence only, without editor cursors (instead of D31)

*   **Pros:** No CodeMirror extension and no cursor encoding.
*   **Cons:** Co-editors cannot see where others are typing.
*   **Reason for Rejection:** Without cursors, two people typing in the same paragraph cannot see each other coming and overwrite each other's text; the CodeMirror extension already exists in the archive, so the cost is a rebuild.

#### Alternative BH: No presence or cursors in R3

*   **Pros:** No `live/presence.ts`, no `cursor-extension.ts`, and no `EditorPort` additions.
*   **Cons:** Live collaboration without any sign of who is there.
*   **Reason for Rejection:** CUJ 14 needs to show who is editing; the cost is two rebuilt modules and is the same as BG plus presence messages.

### Unfetched notes

#### Alternative BI: Fetch an unfetched note from a connected peer when it is opened (instead of D33)

*   **Pros:** Faster opens on a LAN. Live-only phones could hold part of the vault.
*   **Cons:** A new request/response path. In live-only vaults, a note cannot be opened while no peer that holds it is online.
*   **Reason for Rejection:** Live-only vaults keep a full copy, and bucket vaults keep R1's fetch path, so the new path would serve no R3 CUJ.

#### Alternative BJ: Keep live payloads for unfetched notes in a bounded local cache

*   **Pros:** Fewer downloads for a note opened soon after edits arrived, and more edits covered by rescue.
*   **Cons:** The same storage-for-little-benefit trade that R1 rejected (R1 Alternative S: caching content for notes the device does not show). Still needs a snapshot to apply to, so cached ops cannot be verified with `opsHash` until the note is fetched.
*   **Reason for Rejection:** Unverifiable cached ops and a new eviction store, for a benefit that interest-gated sending (D33) already captures for shared open notes.

### Signaling and transport security

#### Alternative BK: Keep MQTT signaling alongside Nostr

*   **Pros:** Existing code, and a second signaling path when Nostr relays are unreachable.
*   **Cons:** Doubles the transport surface to test. MQTT used the old `secretKey` scheme.
*   **Reason for Rejection:** R1 D9 archived MQTT permanently (superseding brief decision 4's "archive behind the interface"), and the code would need a full rewrite to drop `secretKey`.

#### Alternative BL: Bind the DTLS fingerprint in the live handshake in R3

*   **Pros:** Protects against a member device acting as a malicious relay.
*   **Cons:** Requires reaching into Trystero's WebRTC internals.
*   **Reason for Rejection:** Deferred to Phase 2 (brief §D+G). Encrypted signaling already blocks outside relays, and the remaining threat needs a member device.

#### Alternative BM: Ship a hosted TURN server

*   **Pros:** Seconds-level sync even when both sides are behind strict NATs.
*   **Cons:** Costs money and is a hosted service.
*   **Reason for Rejection:** Violates the \$0, no-hosted-service constraint. Users can configure their own through `iceServersJSON`.

---

## Non-Functional Requirements

*   **Security & Privacy.**
    *   **What R3 adds:**
        *   Only active member devices can hold a session. `prove` comes before any data, and the session closes with `bye not-member` when a later member-log fold removes the peer.
        *   Every live op is checked against its author's signature (D29), the same way on both layers. Diffs with unresolved dependencies are rejected before import.
        *   Signaling is encrypted, and room names are unlinkable without the vault secret.
        *   Removal rotates the secret (G22, via R2).
        *   Doorbell events reveal only a random key, an opaque tag, a size, and timing (D32). Rings are bound to `vaultId` and `epoch`, checked for freshness, and rate-limited per sender.
        *   Presence and cursors never leave authenticated sessions.
    *   **What stays open:**
        *   WebRTC connections are not bound to a DTLS fingerprint until Phase 2. A malicious **member** device that relays signaling can interfere with two other members' connection.
        *   Live-only vaults have no backup, so data that exists only on lost devices is gone.
        *   A leaked vault secret lets the holder join signaling rooms and read doorbell timing, but not connect (the challenge fails). Together with the bucket credential, it also decrypts bucket objects of the epochs it covers (R2 D16).
        *   Public relays and STUN servers see IP addresses.
*   **Performance & Latency.**
    *   Direct and LAN: < 5 s edit-to-screen (G20). Live flush every 300 ms, plus network time, plus verification (one shadow import and one Ed25519 check per record; < 16 ms per message target, G27).
    *   Via the bucket with doorbell: 2–5 s while the write budget lasts, otherwise ≤ ~15 s (10 s write + fetch). Without doorbell: R1/R2 timing (10–60 s write delay plus up to 90 s poll).
    *   Joining a live-only vault: one diff per doc plus one verification per record. Coalescing keeps it to about one record per `(doc, peer)` per 10 minutes of typing. The per-record cost on a phone is measured in the M8 spike; at a target of 0.5 ms, 20,000 records ≈ 10 s, verified in slices between docs.
*   **Request budget (B2 free tier, R2 reference of 3 devices).**
    *   Lists (Class C): R2's baseline (≈ 2,029–2,069/day at the 90 s poll) plus one `list` per orphan-rescue attempt (rare: only after a device dies mid-edit). Doorbell fetches use `get`, not `list`.
    *   Downloads (Class B): doorbell fetches replace poll downloads one for one. Short-delay writes stop once the account-wide estimate reaches 80% of `classBDailyCap` (2,000 at the default), or at the 1,500 static fallback without heartbeat data (D28). R2's normal downloads (~200–600 a day for 3 devices) fit under that line.
    *   Writes (Class A, free on B2): short-delay writes add up to 250 a day per device at 3 devices under the fallback.
    *   Nostr: one heartbeat per device per 5 minutes and one ring per bucket write. No bucket cost.
*   **Storage.**
    *   Signature records: about 150 bytes each. Bucket vaults keep one coalesced record per `(doc, peer)` per batch plus the 300 ms records since the last batch. Continuous typing for 8 hours with the 10 s maximum write delay gives at most 2,880 records (≈ 430 KB) per device per day; typical days are far below.
    *   Live-only vaults store the full vault (D33) plus records coalesced every 10 minutes of typing (≤ 48 per doc per 8-hour day).
    *   Bucket vaults keep records inside the encrypted trailing `BatchPartMeta[]` block of each batch payload; R2 cleanup removes them with their batches (R2 §9). Snapshots carry none.
*   **Rollout & Rollback.**
    *   R3 is `0.4.0`, the first upgrade of a published release, so it carries a real settings migration: `settingsVersion` 1 (R2) → 2 adds the live settings with `vaultMode: 'bucket'` for existing vaults.
    *   R2 devices keep working in an R3 vault: they read R3 batches, ignore `metaOffset`/`metaLength` and the trailing part-metadata slice, and stay on bucket timing (D36). They quarantine batches with rescued parts as `foreign-peer`, which stalls `contiguousAcceptedSeq[rescuer]` on those R2 devices, and therefore compaction and cleanup on R2 owners, until they update.
    *   Live-only vaults need R3 on every device.
    *   Rollback to R2 for bucket vaults: live features stop, and R2 reads every R3 batch except those with rescued parts (quarantined as above). IndexedDB moves to version 2 (`'sigs'`), so R2 `0.3.0` cannot open it: rolling back requires `"Reset local cache"` and a resync from the bucket.

## Risks & Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| **Canonical encoding differs across devices or Loro versions** | Valid records fail verification, and live sync falls back to the bucket (or stops, in live-only vaults). | M8 opens with the blocking spike. A pinned normalizer with a `canon` version, a committed corpus run in CI via `npm test` (catching any output change on Loro upgrades), and a fallback to Alternative AW if the spike fails. |
| **Verification cost on mobile** | Editor jank or WebView memory pressure from forks on large notes. | Shadow docs for the 2 open notes avoid a fork per message; forks only for other docs and after a failure. The M8 spike measures `canonicalOps`, shadow import, and `doc.fork()` on the reference phone; the targets in G27 gate M8. |
| **Too many records** (continuous typing) | Storage and join verification grow. | Coalescing at every batch (and every 10 minutes in live-only vaults) replaces 300 ms records. `"Export diagnostics"` includes record counts. |
| **Relays drop ephemeral events from fresh keys** | Doorbell rings are lost. | Configurable relay list from the M9 spike. The 90 s poll stays as backstop. Rings are best-effort by design. |
| **Live-only vault loses its only up-to-date device** | Edits that exist only there are lost. Member-log entries not yet gossiped to another device (for example an approval made just before) are lost. | The Sync tab always says `"Live-only: no backup"`. No recovery key exists for live-only vaults (Non-Goals). `"Add a bucket to a live-only vault"` is listed in Future Improvements. |
| **Live-only invites need the creating owner device online** (D35) | Joining waits until that device's Obsidian is open with the invite room joined. | The invite modal names the device. Invites stay valid for 24 hours (`expiresAt`). |
| **Divergence from a removed device's held-but-unused edits** (D27) | A member that received a removed device's edit just before learning of the removal, and never edits that note again, keeps text the other devices do not have. | Accepted trade-off (D27). Gossiping `member-heads` first narrows the window. Diagnostics count such edits per device. The divergence check (R2 G18: compares doc versions across devices and flags mismatches) flags affected notes in bucket vaults. |
| **Dependency rule abuse by a member** | A member can deliberately build on a removed device's edits it received, so they spread. | The member cannot forge the removed device's signature. The member's own edit carries its name. Accepted under the R2 trust model. |
| **Edits to notes no live receiver had fetched** | If the author dies before uploading, these edits are lost (outside G24). | Interest-gated sending (D33) means only peers holding a note get its edits; notes created live count as fetched, so new notes are covered. |
| **Mobile WebView memory with many sessions** | The app is killed. | `maxLivePeers = 3` on mobile, transfer limits of 50 MB and one at a time (live-only), sessions closed in the background. |
| **Malicious member relaying signaling** (no DTLS binding) | Can interfere with a WebRTC connection between two other members. | Accepted until Phase 2 (brief). The signed challenge still stops a non-member from completing a session. |
| **Two owners create the same secret epoch** | Devices could split across two rooms. | Resolved in R2 (§3 rule 5): the lowest hash wins, and an owner creates a new epoch if the winner's recipients do not match `activeDevices`. The room follows the epoch. |
| **Mixed R2/R3 devices during rollout** | Rescue batches stall R2 owners' compaction for the rescuer's prefix. | D36; documented in Rollout. Rescues are rare, and the stall ends when the R2 device updates. |

---

## Additional Resources

*   [serverless-sync-concepts-brief.md](serverless-sync-concepts-brief.md): §B (attachments), §D+G (signed challenge, vault secret, DTLS deferral), §E1 (doorbell), §E2 (orphan rescue), §R (secret rotation), Build plan M8–M9.
*   [serverless-sync-design.md](serverless-sync-design.md): §3 (latency constraints), §5 (two layers, NAT traversal, request budget), §7 (handshakes).
*   [serverless-sync-r1.md](serverless-sync-r1.md): D2/D7 (content on demand), D9/D10 (archived live layer), the R1 envelope and batch format.
*   [serverless-sync-r2.md](serverless-sync-r2.md): member log, vault secret and encryption (D16, §6), peer proofs (D18), sealing, quarantine, owner snapshots (D21, D22), adoption, removal, poll interval.
*   [`archive/live-layer/`](../../archive/live-layer/): the archived Trystero adapter, local server, LAN discovery, file transfer, chunk engine, asset prober, presence, and cursor extension, used as reference.
*   Nostr [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md) (events, filters, ephemeral range 20000–29999). [Trystero](https://github.com/dmotz/trystero) (Nostr strategy). [Loro documentation](https://loro.dev/docs): `exportJsonInIdSpan`, `export({ mode: 'updates-in-range' })`, `import` / `ImportStatus`, `decodeImportBlobMeta`, `fork`, `frontiersToVV`, `getCursor` / `getCursorPos`.

## Future Improvements

*   **Add a bucket to a live-only vault:** upload the member log, a first full set of batches with records, and `vault.json`, then switch `vaultMode` to `bucket`.
*   **Signature-checked snapshots:** owner snapshot sidecars holding every record for the compacted ranges (with a cleanup rule and an assembly path for unfetched notes), so any device can check that every op in a snapshot was signed by a member. This would let non-owner devices compact again (reversing R2 D21) and let compacted ranges travel live.
*   **DTLS fingerprint binding** (Phase 2).
*   **Fetch an unfetched note from a connected peer** (Alternative BI), if partial copies become important for live-only phones.
*   **Split live-only vaults into their own milestone** if M8 runs long: D26, `live/transfer.ts`, and the live-only invite flow have no dependents in the bucket-vault path.

---

## Detailed Implementation Plan

Work is ordered by milestone. Each milestone passes `npm run build`, `npm run lint`, `npm test`, `npm run test:smoke`, and its exit test. Paths are relative to the repo root and assume R1 and R2 have landed as designed. Items marked *(restore)* copy a file from `archive/live-layer/` and rewrite it to the new contracts; the archived original stays in place.

### M8: Live layer (session, records, live key derivations, transports, presence, live-only vaults)

#### 1. `docs/designs/serverless-sync-r3-spike.md` (Create)

*   **Type / Scope:** Documentation.
*   **Proposed Changes:** Results of the canonical-encoding spike (blocking) and the Trystero Nostr spike. Record: the corpus location (`tests/fixtures/canonical/corpus.json`); the `canon: 1` field lists (peer fields rewritten, metadata fields dropped); the mobile benchmarks from Open Questions; the chosen Trystero version; and the default STUN list. Item 5 starts only after `canon: 1` is pinned here. If the canonical spike fails, update D29/§3 to Alternative AW before continuing.

#### 2. `package.json`, `package-lock.json`, `esbuild.config.mjs`, `manifest.json`, `versions.json`, `src/core/sync/envelope.ts`, `src/core/sync/uploader.ts`, `src/core/sync/compactor.ts`, `src/core/sync-core.ts` (Modify)

*   **Type / Scope:** Build configuration and release.
*   **Proposed Changes:**
    *   Add `trystero` (the version with the Nostr strategy, from the spike) and `ws` as dependencies, and `@types/ws` as a dev dependency (the restored local server calls `require('ws')`). (`nostr-tools` is added in M9, item 30.)
    *   Re-add `@codemirror/state` and `@codemirror/view` as dev dependencies only; `esbuild.config.mjs` already marks them `external`.
    *   `esbuild.config.mjs`: bundle `ws` (esbuild wraps it lazily, so mobile never evaluates it; the LAN adapter requires it only on desktop) and add `bufferutil` and `utf-8-validate` (optional `ws` add-ons) to `external`. Import Trystero only through `trystero/nostr` so other strategies are not bundled.
    *   In the release commit: bump `version` to `0.4.0` in `package.json`, `package-lock.json`, `manifest.json`, and `versions.json`; export `DEFAULT_PLUGIN_VERSION = '0.4.0'` from `src/core/sync/envelope.ts` and replace the inline `'0.2.0'` / `DEFAULT_PLUGIN_VERSION` fallbacks in `src/core/sync-core.ts`, `src/core/sync/uploader.ts`, and `src/core/sync/compactor.ts`.

#### 3. `src/core/ports.ts` (Modify)

*   **Type / Scope:** Core interfaces.
*   **Proposed Changes:**

    ```ts
    export type StoreName = 'notes' | 'bases' | 'outbox' | 'meta' | 'logs' | 'sigs';

    export interface PeerConn {
      readonly kind: 'direct' | 'lan';
      readonly roomId: string;
      send(bytes: Uint8Array): void;
      onMessage(cb: (bytes: Uint8Array) => void): void;
      onClose(cb: (reason: string) => void): void;
      close(reason: string): void;
    }
    export interface PeerTransport {
      start(): Promise<void>;
      stop(): Promise<void>;
      joinRoom(room: { id: string; password: string }): Promise<void>;
      leaveRoom(roomId: string): Promise<void>;
      onConnection(cb: (conn: PeerConn) => void): void;
      onError(cb: (reason: 'relay-unreachable' | 'no-route' | string) => void): void;
    }
    export interface EditorPort {                           // R1 + optional R3 additions
      ignoreNext(path: string): void;
      isEditorOpen(path: string): boolean;
      onSelectionChange?(cb: (path: string, anchor: number, head: number) => void): () => void;
      renderRemoteCursors?(path: string, cursors: Array<{ deviceId: string; name: string; color: string; anchor: number; head: number }>): void;
    }
    ```

    The new `EditorPort` methods are optional, so existing stubs (`tests/smoke/core-smoke.ts`) keep compiling. `DoorbellPort` is added in M9 (item 29).

#### 4. `src/core/testing/in-memory-transport.ts` (Create), `src/core/testing/in-memory-local-store.ts`, `tests/sim/harness.ts`, `tests/sim/sim-device.ts` (Modify)

*   **Type / Scope:** Test doubles and harness.
*   **Proposed Changes:**
    *   `in-memory-transport.ts`: an `InMemoryNetwork` that pairs `PeerConn`s between simulated devices in the same room. Fault hooks: `drop(p)`, `delay(ms)`, `partition(deviceA, deviceB)`, `disconnect(deviceId)`. Room membership is keyed by `roomId` and `password`, so a device on the wrong epoch never connects. Supports several rooms per device.
    *   `in-memory-local-store.ts`: add `'sigs'` to `STORE_NAMES`.
    *   `harness.ts` / `sim-device.ts`: the harness gains `network: InMemoryNetwork`; each simulated device gets a transport on it and optional `EditorPort` cursor stubs.

#### 5. `src/core/live/canonical.ts` (Create)

*   **Type / Scope:** Core module (pure).
*   **Proposed Changes:** `canonicalOps(doc, peer, start, end, canon = 1) → Uint8Array`, as in §3 with the field lists from item 1. Declares and exports `class UnsupportedCanon extends Error`, thrown for unknown versions. Test corpus: `tests/fixtures/canonical/corpus.json` (entries of Loro updates as base64 plus expected canonical bytes).

#### 6. `src/core/live/records.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:**
    *   Re-exports `SigRecord` from `src/core/sync/envelope.ts`; implements `signRecord(identity, doc, docId, peer, start, end, deps, bridgeK?) → SigRecord` and `recordHash(r) → string`, as in §3;
    *   `RecordStore` over `LocalStore('sigs')`, one value per `docId` (§3): `put(records, src)`, `markBucket(docId, records)`, `replaceSubsumed(docId, coalesced)`, `rangesFor(docId)`, `coveringRecords(docId, spans)`;
    *   `verifyDiffBeforeImport(shadow, docId, bytes, records, memberState, recordStore) → { ok: true; records } | { ok: false; reason: VerifyReason }` (mutates only `shadow`; never mutates the real doc or `recordStore`), with `VerifyReason = 'pending-deps' | 'uncovered-range' | 'bad-signature' | 'unknown-device' | 'removed' | 'foreign-peer' | 'ops-mismatch' | 'unsupported-canon'`, matching R2's `QuarantineReason` names where they overlap;
    *   `createBatchPartsVerifier({ vault, noteStore, recordStore, getMemberState, onConfirmedSpans? }) → BatchPartsVerifier` (injected into `BatchVerifier` by `sync-core.ts` so `sync/` never imports `live/`): groups all parts in a batch by `docId`, skips removed-author `rescueOf` parts not admitted by `acceptRemovedRecords` (`rescue-part-dropped`), runs full shadow verification (§3 steps 1–3) on fetched docs (`VAULT_DOC_ID` and fetched notes), runs the §3 stateless checks (`decodeImportBlobMeta` coverage, signatures, membership, peer ownership) on unfetched notes at poll time, stores accepted records with `src: 'bucket'`, and invokes `onConfirmedSpans`;
    *   `exportRecordedSpans(doc, docId, theirVersion, recordStore) → { bytes, records }`, which exports genesis ranges and ranges with records, on record boundaries.

#### 7. `src/core/live/flusher.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:**
    *   `RangeSigner`: `closePending(docId)` and `closeAll()` as in §1: for each own peer present in `doc.version()` (main peer and every bridge peer, with its `k`), the pending range is `[lastSignedEnd(peer), version[peer])` from `RecordStore.rangesFor`. One record per peer range; `deps` from the range's changes (§3). `coalesce(docId, peer, span)` re-signs one record over a contiguous span and calls `replaceSubsumed`. Genesis ranges get no record.
    *   `Flusher`: subscribes to local updates of every note doc **and `VAULT_DOC_ID`**. Every 300 ms with changes, or on a doc switch, calls `closePending(docId)` and emits `{ docId, bytes, records }` (bytes exported for the closed ranges) to the session manager. Live-only vaults: coalesces on doc switch, 60 s idle, or every 10 minutes of typing, and emits records-only `live`.
    *   Calls `closeAll()` on clean shutdown.

#### 8. `src/core/live/session.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:** A state machine per `PeerConn` implementing §4: both `hello` modes, `prove` (exact byte layout from §4; rejects all other messages before both proofs pass), epoch check and handover mode, `member-heads`/`member-entries`, `secret-request`/`secret-bundle` (both `SecretBundle` and `r2Envelope` forms), `have` (including incremental `docs`/`dropped`), `diff`, `live` (including records-only), `presence`/`cursor`, `blob-*` (live-only), `bye`, and `part` reassembly with the limits in §4. It re-checks the peer's membership on every member-state change and closes with `bye { reason: 'not-member' }` when the peer is removed. Backpressure follows §4. Incoming `diff` and `live` payloads are checked with `verifyDiffBeforeImport` against the session manager's shadow before importing into the real doc.

#### 9. `src/core/live/session-manager.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:**
    *   Starts each transport once and joins/leaves rooms: the current vault room (from `deriveLive`), the old room while `LocalStore('meta', 'handover').until` is in the future (handover mode), and invite rooms (§9).
    *   Applies the connection policy (§5): `maxLivePeers` (resolving `0` to 8 desktop / 3 mobile), one session per device with LAN preferred and the lower-`deviceId` glare rule, and the eviction rule.
    *   Fans out `live` from the flusher only to sessions whose last `have` lists the doc (`VAULT_DOC_ID` always). Marks a doc created by a live `vaultDoc` op as fetched (D33) and sends an incremental `have` for it so peers stream its initial ops.
    *   Owns the shadow-doc LRU (2 docs) and feeds it local and accepted remote updates.
    *   Exposes `peers$: Array<{ deviceId; state: 'direct' | 'lan' | 'via-backup' | 'offline' | { failed: string }; activeDocId? }>` and `setHeartbeatSource(fn: (deviceId) => number | undefined)`, which M9's doorbell sets so `via-backup` can be computed.
    *   Follows the app lifecycle: `onAppBackground` closes all sessions and stops transports on mobile (called by `SyncCore` after `RangeSigner.closeAll()`), `onAppForeground` restarts them.

#### 10. `src/core/members/crypto.ts` (Modify, from R2)

*   **Type / Scope:** Core module.
*   **Proposed Changes:**
    *   `SECURE_KEY_LIVE_INVITES = 'op2p:live-invites'` constant for `SecureStore` (R2 D23).
    *   `deriveLive(secret, vaultId, epoch) → { roomId, signalPassword, doorbellKey, doorbellTag }` and `deriveInviteRoom(inviteRoomKey) → { roomId, password }`, as in §2 and §9.
    *   Split `createEpoch(store, …)` into pure `buildEpoch({ vaultId, prevKeyRing, epoch, recipients, aadPurpose, recoveryPublicKey?, random }) → { op: MemberOp; keyRing: KeyRing; sealed: Record<string, Uint8Array> }` (no I/O; seals the serialized `keyRing` per recipient using R2's 3-argument `sealAad(vaultId, recipientId, aadPurpose)`, plus `'recovery'` when `recoveryPublicKey` is set) and the existing `createEpoch`, which calls `buildEpoch` with `aadPurpose: 'key-ring'`, wraps each entry in R2's signed `sealed-key` envelope, writes `keys/secret/<epoch>/*` to `ObjectStore`, persists `keyRing` in `SecureStore`, and returns `op: MemberOp` as before.
    *   Live-only delivery: `buildSecretBundle(identity, vaultId, epoch, sealed) → SecretBundle` (signs `"op2p-bundle-v1" ‖ msgpack({ vaultId, epoch, sealed, signer: identity.deviceId }, keys sorted)` over `sealed` built with `aadPurpose: \`live-secret-bundle:${epoch}\``) and `openSecretBundle(identity, vaultId, bundle, memberState) → KeyRing`, which checks `bundle.signer` is an active owner, verifies `bundle.sig`, and calls `unseal` with `sealAad(vaultId, identity.deviceId, \`live-secret-bundle:${bundle.epoch}\`)`.

#### 11. `src/core/members/log.ts` (Modify, from R2)

*   **Type / Scope:** Core module.
*   **Proposed Changes:** `MemberLogStore` accepts an optional `ObjectStore` (absent in live-only vaults, where it keeps the log only in `LocalStore`). New `ingestGossip(entries)`: verifies entries received over sessions with the same rules as bucket entries (signature, `genesisHash` chain), appends them to the local copy, and refolds. In bucket vaults, gossiped entries are folded at once and the bucket copy stays authoritative on the next poll.

#### 12. `src/core/members/service.ts` (Modify, from R2)

*   **Type / Scope:** Core module.
*   **Proposed Changes:**
    *   `createVault` without an `ObjectStore` for live-only vaults (§9), using `buildEpoch` (`aadPurpose: 'live-secret-bundle:1'`), persisting `keyRing` in `SecureStore`, appending `op`, and storing the signed `SecretBundle`.
    *   `removeMember`: in live-only vaults, build the next epoch with `buildEpoch` (`aadPurpose: \`live-secret-bundle:${nextEpoch}\``), gossip R2's `remove` and `secret-epoch` entries, and send the new owner-signed `secret-bundle` to connected members. Bucket vaults need no change, because R2 already rotates.
    *   `createLiveInvite()`: generates `inviteId`, token `T`, and `inviteRoomKey`; stores the invite record in `SecureStore` under `SECURE_KEY_LIVE_INVITES` (§9, R2 D23); returns the QR payload including `ownerDeviceKey` and `expiresAt` (24 hours).
    *   `joinLiveInvite(qr)`: pins `genesisHash`, joins the invite room, and opens the invite-mode session.
    *   Owner-side approval in a session: deletes `inviteId` from `SECURE_KEY_LIVE_INVITES` immediately (marking it used on the sole holder under D35), appends R2's standard `add` `MemberOp` (no `inviteId` field on `MemberOp`), sends `member-entries` and a sealed `secret-bundle`, and prunes expired invites (`expiresAt <= now`).

#### 13. `src/core/live/dependency-rule.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:** `acceptRemovedRecords(shadow, removedRecords, memberRecords, memberState) → Set<recordHash>`: the rule from §6, using `frontiersToVV` on the verification shadow. `extraPartsHook(noteStore, vault, recordStore, getMemberState) → (docId, ownRecords) => Promise<Array<{ bytes: Uint8Array; meta: BatchPartMeta }>>`: for each removed device `R`, exports `R`'s ranges with `src: 'live'` that `ownRecords` depend on and returns `{ bytes, meta: { records, rescueOf: R } }` to be packed **before** the signer's own part for `docId`. `heldOnlyCount()` for diagnostics.

#### 14. `src/core/live/presence.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:** Sends `presence` (15 s and on change, including desktop `lanAddrs` when provided by the LAN transport) and `cursor` (100 ms throttle, docs the peer has, encoded Loro cursors, clear on close). Caches active members' `lanAddrs` in `LocalStore('meta', 'knownLanHosts')` (up to 8 entries) for mobile LAN dialing (§5). Receives and resolves cursors with `getCursorPos`, and calls `EditorPort.renderRemoteCursors` when present. `presence$` for the peer list. Respects `sharePresence` and `showCursors`.

#### 15. `src/core/live/transfer.ts` (Create) *(restore)*

*   **Type / Scope:** Core module (live-only vaults).
*   **Proposed Changes:** Rebuilt from `archive/live-layer/file-transfer.service.ts`, `chunk-engine.service.ts`, and `asset-prober.service.ts` over the session's `blob-have` / `blob-request` / `blob-chunk` messages (§4):
    *   probe who has a `blobHash`;
    *   64 KB chunks;
    *   resume by chunk index (`fromChunk`);
    *   sha256 check against `blobHash` before writing through `DiskPort`;
    *   mobile limits (one at a time, skip files over 50 MB with a notice);
    *   `transfers$` for the Sync tab.

#### 16. `src/core/sync/envelope.ts`, `uploader.ts`, `verifier.ts`, `poller.ts`, `content-fetcher.ts`, `quarantine.ts` (Modify)

*   **Type / Scope:** Core modules (`src/core/sync/` — zero imports from `src/core/live/`).
*   **Proposed Changes:**
    *   `envelope.ts`: `FORMAT_VERSION = 2`, `MIN_READER_VERSION = 1`. Declare `SigRecord` and `BatchPartMeta = { records?: SigRecord[]; rescueOf?: string }`. `BatchPart` stays `{ docId, offset, length }`; `EnvelopeHeader` gains optional `metaOffset?: number` and `metaLength?: number`. Add `packBatchPayload(parts: Array<{ docId: string; bytes: Uint8Array; meta?: BatchPartMeta }>) → { parts: BatchPart[]; payload: Uint8Array; metaOffset?: number; metaLength?: number }` and `decodePartMeta(plaintext: Uint8Array, header: EnvelopeHeader) → BatchPartMeta[] | { invalid: QuarantineReason }` (appending/decoding the trailing msgpack `BatchPartMeta[]` block inside the decrypted batch payload, §3).
    *   `uploader.ts`: before packing, after `incrementLastEdit`, call injected `rangeSigner?.closePending(docId)` for every doc in the batch, then `rangeSigner?.coalesce` per `(docId, own peer)`. For each `docId`, prepend any entries returned by injected `extraParts?(docId, ownRecords)` (`rescueOf: R`) **before** the device's own part, and pack `parts` + trailing `BatchPartMeta[]` with `packBatchPayload`. `buildRescueBatch({ parts })` writes `rescueOf` parts through the normal create-only path under the device's own prefix. After a confirmed `PUT`, call injected `onBatchUploaded?(records)` to mark records `src: 'bucket'`.
    *   `verifier.ts`: add async `verifyParts(ctx)` on `BatchVerifier` delegating to an optional injected `BatchPartsVerifier` hook (wired by `sync-core.ts` from `live/records.ts`, item 6). When `metaOffset` is present, decode `BatchPartMeta[]` and run `verifyParts`.
    *   `poller.ts`: after envelope decryption and header verification, pass decoded `parts` + `BatchPartMeta[]` + `isFetched` to `verifier.verifyParts`: fetched docs (`VAULT_DOC_ID` and fetched notes) undergo grouped shadow verification before import, unfetched notes undergo the §3 stateless checks before `docBatches` indexing, skipped removed-author `rescueOf` parts do not quarantine the batch (`contiguousAcceptedSeq` still advances), and any other failure quarantines the batch with its `QuarantineReason`.
    *   `content-fetcher.ts`: when replaying post-snapshot batches for a newly fetched note, call `verifier.verifyParts` with `isFetched: () => true` on each batch's `docId` part group against the reconstructed `LoroDoc`, quarantining any batch that fails at fetch time. In `freeUpSpace()`, skip docs reported by an optional `hasPendingRescue?(docId)` hook.
    *   `quarantine.ts`: `QuarantineReason` gains `'uncovered-range' | 'ops-mismatch' | 'pending-deps' | 'unsupported-canon'`.

#### 17. `src/core/sync-core.ts` and `src/core/index.ts` (Modify)

*   **Type / Scope:** Core composition root.
*   **Proposed Changes:**
    *   `SyncCorePorts`: `objectStore?: ObjectStore`, `transports?: PeerTransport[]`, `doorbell?: DoorbellPort` (M9). `SyncCoreSettings`: the §12 fields.
    *   Wire the range signer, flusher, record store, session manager, live key derivation, dependency rule (`extraParts` hook on `Uploader`), `createBatchPartsVerifier` (`BatchPartsVerifier` hook on `BatchVerifier`), presence, and transfer.
    *   `start()` starts the session manager and transports only when `settings.liveEnabled` is true; `setLiveEnabled(bool)` starts or stops them dynamically. `stop()` and `onAppBackground()` await `rangeSigner.closeAll()` before closing sessions and stopping transports.
    *   `vaultMode` decides the wiring. `'live-only'` has no `ObjectStore`, so the poller, uploader, compactor, and cleanup are not created, and `keepFullCopy` is forced on.
    *   New API: `createLiveOnlyVault()`, `createLiveInvite()`, `joinLiveInvite(qr)`, `peers$`, `presence$`, `transfers$`, `setLiveEnabled(bool)`.

#### 18. `src/bootstrapper.ts` and `src/main.ts` (Modify)

*   **Type / Scope:** Plugin composition root.
*   **Proposed Changes:**
    *   `bootstrapper.ts`: stop returning early when S3 credentials are missing if `vaultMode === 'live-only'` and a local vault exists; add first-run setup methods `createLiveOnlyVaultWithSetup()` (persists `vaultMode: 'live-only'` and `keepFullCopy: true`, starts `SyncCore` without `S3ObjectStore`, calls `core.createLiveOnlyVault()`) and `joinLiveInviteQr(qr)` (persists `vaultMode: 'live-only'`, `keepFullCopy: true`, and `qr.relays` merged into `nostrRelays`, starts `SyncCore` without `S3ObjectStore`, calls `core.joinLiveInvite(qr)`); instantiate `NostrTransport` and (when `lanEnabled` is true, on **both desktop and mobile**) `LanTransport` and pass them with `settings.liveEnabled` into `createSyncCore`; attach `visibilitychange` to `onAppBackground` / `onAppForeground` on mobile; bridge `peers$`, `presence$`, and `transfers$` to `src/ui/loroStore.ts`.
    *   `main.ts`: `loadSettings()` reads the stored `settingsVersion` instead of hardcoding `1`; if it is missing or `1`, add the §12 defaults with `vaultMode: 'bucket'`, set `settingsVersion: 2`, and save. Register the cursor extension with `registerEditorExtension`. `onunload()` delegates to `void this.bootstrapper.destroy()`, which invokes `core.stop()` (including `rangeSigner.closeAll()`).

#### 19. `src/adapters/network/nostr-transport.ts` (Create) *(restore)*

*   **Type / Scope:** Adapter.
*   **Proposed Changes:** Rewritten from `archive/live-layer/trystero-adapter.ts`. `PeerTransport` over `joinRoom({ appId: 'op2p', password, relayUrls, rtcConfig: { iceServers } }, roomId)` from `trystero/nostr`, one Trystero room per `joinRoom` call sharing the relay configuration. One raw-bytes action per peer mapped to `PeerConn` (`kind: 'direct'`, `roomId`). `iceServersJSON` parsing with the default STUN fallback (§5). Maps relay and ICE failures to `onError` reasons.

#### 20. `src/adapters/network/lan/local-server.service.ts`, `src/adapters/network/lan/lan-discovery.service.ts`, `src/adapters/network/lan/local-network-host-election.service.ts` (Create) *(restore)* and `src/adapters/network/lan-transport.ts` (Create)

*   **Type / Scope:** Adapters.
*   **Proposed Changes:**
    *   Copy the three files from `archive/live-layer/` into `src/adapters/network/lan/` and rewrite them from the archived JSON `y-webrtc` signaling server to the §5 binary msgpack framing (`lan-join`, `lan-leave`, `lan-open`, `lan-data`, `lan-close`): remove all `secretKey`, `sync-orchestrator`, and `network-manager` dependencies; bind `0.0.0.0:lanPort` (default `41239`) with `require('ws')` only on desktop (falling back to client-only dialing `127.0.0.1:lanPort` on `EADDRINUSE`); announce only `{ type: 'op2p-lan-v1', instanceId, port, rooms }` over UDP multicast `224.0.0.114:41238` on desktop (`dgram` never required on mobile); verify room `token` before pairing or routing frames between clients.
    *   `lan-transport.ts` implements `PeerTransport` (`kind: 'lan'`, multi-room): desktop runs host + client (higher `instanceId` dials lower `instanceId` on shared `roomId`, and exposes local `ip:lanPort` addresses for `presence.lanAddrs`), while mobile runs browser `WebSocket` client-only, dialing `lanHost` (if set) and cached `LocalStore('meta', 'knownLanHosts')` endpoints (§5) and refreshing `knownLanHosts` on connect.
    *   Copy `archive/live-layer/tests/local-server.service.test.ts` to `tests/adapters/lan/local-server.service.test.ts` and rewrite it for binary msgpack framing and room-token routing; add `tests/adapters/lan/lan-transport.test.ts` (room filtering, multi-room multiplexing, client-to-client relay via desktop host, mobile client-only dialing `lanHost` and `knownLanHosts`).

#### 21. `src/adapters/obsidian/cursor-extension.ts` (Create) *(restore)* and `src/adapters/obsidian/obsidian-vault-watcher.ts` (Modify)

*   **Type / Scope:** Adapters.
*   **Proposed Changes:**
    *   `cursor-extension.ts`: rebuilt from `archive/live-layer/cursor-extension.ts` as a CodeMirror 6 `StateField` + `ViewPlugin` showing remote carets and selections, with name labels fading after 3 s idle. It also includes an `EditorView.updateListener` that reports selection changes with the file path from Obsidian's `editorInfoField`, and keeps a `path → EditorView` map of open views.
    *   `obsidian-vault-watcher.ts`: implement `onSelectionChange` (subscribing to the extension's selection events; Obsidian's `Editor` has no selection event) and `renderRemoteCursors` (dispatching a `StateEffect` to the `EditorView` for that path). (`tests/__mocks__/obsidian.ts` is updated in item 27 with `editorInfoField` and `Plugin.registerEditorExtension` stubs.)

#### 22. `src/adapters/storage/indexed-db.provider.ts` (Modify)

*   **Type / Scope:** Adapter.
*   **Proposed Changes:** `DB_VERSION = 2` adds the `'sigs'` object store in `STORE_NAMES` (upgrade handler, no data migration). Uses the existing IndexedDB database rather than creating a second one; rolling back to R2 requires resetting the local cache (see Rollout & Rollback).

#### 23. `src/settings-types.ts`, `src/settings.ts` (Modify)

*   **Type / Scope:** Settings.
*   **Proposed Changes:**
    *   `settingsVersion: 2` with the §12 fields (`lanPort: 41239`, `lanHost: ''`, `maxLivePeers: 0` = auto). The migration itself runs in `main.ts` (item 18).
    *   New **Live** section: live and LAN toggles, `lanPort` (desktop, also displaying detected local `ip:lanPort` addresses) and `lanHost` (optional manual desktop `ip` or `ip:port` for mobile / cross-subnet LAN), Nostr relays, ICE servers (validated as JSON; invalid input shows a notice and keeps the default), `maxLivePeers` (Auto / number), presence and cursor toggles.
    *   The first-run screen offers `"Create vault in a bucket"` (R1/R2) or `"Create live-only vault"` (§9, wired to `bootstrapper.createLiveOnlyVaultWithSetup()`), with the no-backup warning.
    *   The Doorbell subsection is added in M9 (item 37).

#### 24. UI: `src/ui/link-modals.ts`, `src/ui/members/modals.ts`, `src/ui/loroStore.ts`, `src/ui/components/views/SyncView.svelte`, `src/ui/components/sync/Quarantine.svelte`, `src/adapters/obsidian/status-bar.ts` (Modify); `src/ui/components/sync/PeerList.svelte` (Create)

*   **Type / Scope:** UI.
*   **Proposed Changes:**
    *   `link-modals.ts`: the QR `v: 2` `live-invite`, and a scanner that detects `type: 'live-invite'` and runs `joinLiveInvite`, with a waiting screen (`"Keep this open until <owner device> approves"`).
    *   `members/modals.ts`: the live-only invite modal (names the creating device, 24-hour expiry) and the in-session approval modal (`deviceName`, fingerprint).
    *   `loroStore.ts`: Svelte stores for `peers$`, `presence$`, and `transfers$`.
    *   `PeerList.svelte`: §11 states with reasons and active notes.
    *   `SyncView.svelte`: adds the peer list, transfers (live-only), and the live-only banner.
    *   `Quarantine.svelte`: labels for the new `QuarantineReason` values.
    *   `status-bar.ts`: `"Live · N"` / `"Backup only"` / `"Live-only · N online"`.

#### 25. `.eslintrc.cjs` and `jest.config.js` (Modify)

*   **Type / Scope:** Tooling.
*   **Proposed Changes:**
    *   `.eslintrc.cjs`: extend the `src/core/**` `no-restricted-imports` rule with `trystero`, `trystero/*`, `nostr-tools`, `nostr-tools/*`, `ws`, and `@codemirror/*`.
    *   `jest.config.js`: add `trystero` and `nostr-tools` to the `transformIgnorePatterns` exception list so their ESM builds are transformed in adapter tests.

#### 26. `archive/live-layer/README.md` (Create)

*   **Type / Scope:** Documentation.
*   **Proposed Changes:** List which archived files R3 rebuilt, and where. The archived originals stay as historical reference. MQTT files stay archived permanently.

#### 27. Tests for M8 (Create, plus listed updates)

*   **Type / Scope:** Unit, adapter, simulation, and smoke tests.
*   **Proposed Changes:**
    *   `tests/core/canonical.test.ts`: corpus round trip; the same range gives identical bytes after different import orders; unknown `canon` throws `UnsupportedCanon`.
    *   `tests/core/records.test.ts`: sign/verify; a tampered op gives `ops-mismatch`; a wrong `deps` gives `ops-mismatch`; a range not fully covered gives `uncovered-range`; a diff with a missing dependency gives `pending-deps` and the real doc is unchanged; a bridge peer with a valid `k` is accepted; another member's peer gives `foreign-peer`; `exportRecordedSpans` skips ranges without records and includes genesis ranges; `RecordStore` keeps one value per doc and `replaceSubsumed` prunes 300 ms records.
    *   `tests/core/flusher.test.ts`: `closePending` signs exactly the uncovered own-peer ranges (main and bridge); a restart after a crash signs the gap; `coalesce` replaces subsumed records; `VAULT_DOC_ID` is flushed; the uploader's `incrementLastEdit` commit gets a record before packing.
    *   `tests/core/session.test.ts`: messages before `prove` are rejected; a non-member gets `bye not-member`; mismatched epochs complete `prove` and the side behind gets the key ring through `secret-request`; handover mode answers only `member-heads`/`secret-request`; invite mode checks `proof` and `ownerDeviceKey`; gossip spreads a `remove` and closes the removed peer's session; `part` reassembly and its limits.
    *   `tests/core/session-manager.test.ts`: `maxLivePeers` and eviction; LAN preferred; glare keeps the lower `deviceId`; `live` goes only to peers whose `have` lists the doc; a doc created live counts as fetched; background closes and foreground reconnects; handover room left after `until`.
    *   `tests/core/presence.test.ts`: presence cadence; cursor throttle; clear on close; settings respected.
    *   `tests/core/members-crypto-live.test.ts`: live derivations are stable and distinct from R2's `dataKey`; a device on the old epoch derives a different room; `buildEpoch` matches `createEpoch`'s output; a secret bundle opens only for its recipient, yields the full key ring, and is rejected if not owner-signed.
    *   `tests/core/members-log-gossip.test.ts`: `ingestGossip` accepts valid entries and rejects entries off the `genesisHash` chain; works without an `ObjectStore`.
    *   `tests/core/dependency-rule.test.ts`: a removed device's record that a member's accepted record depends on is accepted, on both layers; a held-but-unused one is rejected elsewhere; after the holder edits the note again, it is accepted; the hook attaches only `src: 'live'` ranges as `rescueOf` parts.
    *   `tests/core/transfer.test.ts`: chunked transfer with resume; hash mismatch rejected; mobile size cap.
    *   `tests/core/settings-migration.test.ts`: version 1 settings migrate to version 2 with `vaultMode: 'bucket'`, `lanPort: 41239`, `lanHost: ''`; version 2 settings are unchanged.
    *   `tests/adapters/nostr-transport.test.ts`: multi-room `joinRoom` / `leaveRoom` sharing relay configuration, `PeerConn` raw-byte framing, `iceServersJSON` parsing with default STUN fallback, and `onError` mapping against mocked `trystero/nostr` rooms.
    *   `tests/adapters/cursor-extension.test.ts`: remote cursor decoration rendering, 3 s label fade, and selection-change reporting via `editorInfoField`.
    *   `tests/sim/live.test.ts`: the brief's M8 exit test on `InMemoryNetwork`. Two devices get each other's edits through `live` within the simulated 5 s. A partition falls back to the bucket. A forged record, a foreign peer, or a diff with missing dependencies is never applied on either layer. Remove-while-live: a member that built on the removed device's edit converges with every other device, and no device holds pending ops. A member that only held it is the one allowed exception, until it edits that note again (D27).
    *   `tests/sim/live-only.test.ts`: create a live-only vault, invite and approve in session, full catch-up including attachments, removal rotates the epoch and the removed device cannot reconnect.
    *   `tests/smoke/core-smoke.ts` (Modify): two `SyncCore`s connect over `InMemoryNetwork`, exchange a live edit, and verify records.
    *   Existing test files to update (Modify):
        *   `tests/__mocks__/obsidian.ts`: add `editorInfoField` and `Plugin.registerEditorExtension` stubs;
        *   `tests/core/envelope.test.ts`: assert `FORMAT_VERSION === 2`, `MIN_READER_VERSION === 1`, round-trip `metaOffset`/`metaLength` and trailing `BatchPartMeta[]`, and verify R2 `part.offset`/`part.length` slicing ignores the trailing block;
        *   `tests/core/uploader.test.ts`: update literal `formatVersion: 1` / `pluginVersion: '0.2.0'` expectations to `2` / `'0.4.0'`, and test pre-pack `RangeSigner` close/coalesce, `extraParts` ordering, and `buildRescueBatch`;
        *   `tests/core/verifier.test.ts`, `tests/core/poller.test.ts`, `tests/core/content-fetcher.test.ts`: test `BatchVerifier.verifyParts`, per-`docId` multi-part grouping, stateless poll-time checks on unfetched notes vs. fetch-time shadow verification in `ContentFetcher`, and non-quarantining skip of removed-author `rescueOf` parts;
        *   `tests/core/compactor.test.ts`: update `pluginVersion` fallback assertions to `'0.4.0'`;
        *   `tests/sim/harness.test.ts`: update `InMemoryLocalStore` store coverage to all 6 stores (adding `'sigs'`).

### M9: Doorbell, write budget, orphan rescue, request counters

#### 28. `docs/designs/serverless-sync-r3-spike.md` (Modify)

*   **Type / Scope:** Documentation.
*   **Proposed Changes:** Add the relay spike results: ephemeral-event acceptance from fresh keys, rate limits, forwarding latency, the default relay list, and the heartbeat interval.

#### 29. `src/core/ports.ts` (Modify)

*   **Type / Scope:** Core interfaces.
*   **Proposed Changes:**

    ```ts
    export interface DoorbellPort {
      publish(tag: string, content: string): Promise<void>;
      subscribe(tag: string, cb: (content: string) => void): () => void;
    }
    ```

#### 30. `package.json`, `package-lock.json` (Modify) and `src/adapters/network/nostr-client.ts` (Create)

*   **Type / Scope:** Dependencies and adapter.
*   **Proposed Changes:**
    *   `package.json` / `package-lock.json`: add `nostr-tools` as a dependency.
    *   `nostr-client.ts`: `DoorbellPort` using `nostr-tools` (`generateSecretKey` per session, `finalizeEvent`, `SimplePool`). `publish` sends kind `25050` with the `t` tag to the configured relays. `subscribe` uses the filter from §10. Reconnects on resume.

#### 31. `src/core/testing/in-memory-doorbell.ts` (Create); `tests/sim/harness.ts`, `tests/sim/sim-device.ts` (Modify)

*   **Type / Scope:** Test double and simulation harness.
*   **Proposed Changes:**
    *   `in-memory-doorbell.ts`: a shared `InMemoryDoorbell` bus with drop and delay hooks.
    *   `harness.ts` / `sim-device.ts`: attach `doorbell: InMemoryDoorbell` to the simulation harness and pass a per-device `DoorbellPort` handle into each `SimDevice`'s `createSyncCore` ports.

#### 32. `src/core/live/doorbell.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:**
    *   `ring(kind, key?, seq?)`: build `Ring` (with `vaultId`, `epoch`), sign with the device key, encrypt with `doorbellKey` and the AAD from §10, publish.
    *   `heartbeat()` every 5 minutes in the foreground, carrying today's `{ b, c }` from `RequestCounter.getUsageToday()`.
    *   On receive: decrypt and apply every check from §10: signature, active-member check (`activeOwner` required when `kind === 'manifest'`), `vaultId`/`epoch`, `at` within ±5 minutes, not own ring, per-kind `key` format (`${vaultId}/updates/${deviceId}/` + 12 digits for `'batch'`; `${vaultId}/snapshots/manifest/${deviceId}/` + 12 digits for `'manifest'`; `${vaultId}/members/log/` + `^\d{12}-[0-9a-f]{16}$` for `'member'`; `undefined` for `'heartbeat'`), and 2 s per-sender cooldown. Dispatch `'batch'` and `'manifest'` to `poller.fetchKey(key)` and `'member'` to `memberLogStore.fetchKey(key)`.
    *   Track heartbeat times and `{ b, c }` per device; register `setHeartbeatSource` on the session manager so it can mark devices `via-backup`.
    *   Respect the `doorbell` flag.

#### 33. `src/core/sync/write-budget.ts` (Create); `src/core/sync/uploader.ts`, `src/core/sync/compactor.ts`, `src/core/members/log.ts`, `src/core/members/service.ts`, `src/core/sync-core.ts` (Modify)

*   **Type / Scope:** Core modules.
*   **Proposed Changes:**
    *   `write-budget.ts`: `shortDelayAllowed({ doorbellOn, viaBackupPeers, activeDevices, ownUsage, peerClassB, classBDailyCap, doorbellDownloadBudget }) → boolean`, the primary and fallback rules from §10. `peerClassB` is the map of latest heartbeat `b` per device for today (empty → fallback). No separate counter store: `ownShortWritesToday` is `ownUsage.shortA`.
    *   `uploader.ts`: pick 2 s / 10 s or 10 s / 60 s per flush window from `shortDelayAllowed` using `requestCounter.getUsageToday()`; call `requestCounter.recordShortWrite()` on short-delay batch uploads; call `doorbell.ring('batch', key, seq)` after each successful batch `PUT`.
    *   `compactor.ts`: `ring('manifest', key)` after each manifest write.
    *   `members/log.ts` / `members/service.ts`: `ring('member', key)` after each member-entry write; add `memberLogStore.fetchKey(key)` to download, verify, append, and fold a single `members/log/<seq>-<hash16>` entry if not yet stored locally (fetching `keys/secret/<newEpoch>/<myDeviceId>` as in a poll when folding advances `secret-epoch`).
    *   `sync-core.ts`: wrap `ports.objectStore` (when present) in `RequestCounter` (item 36) so all bucket modules and `SimDevice` share it; inject `requestCounter` into `Uploader`, `Doorbell`, and `Diagnostics`; wire `Doorbell` into `Uploader`, `Compactor`, `MemberLogStore`, and `Poller`, and wire `Rescue` (`onConfirmedSpans`, `hasPendingRescue`).

#### 34. `src/core/sync/poller.ts` (Modify)

*   **Type / Scope:** Core module.
*   **Proposed Changes:** `fetchKey(key)` handles both `'batch'` and `'manifest'` doorbell keys:
    *   `${vaultId}/updates/<d>/<seq>`: skips if already covered by `poller:cursor:<d>` or in `fetchedAhead`; otherwise downloads one batch object, decrypts, verifies (via `BatchVerifier.verifyParts`), indexes in `docBatches`, imports fetched parts, and adds `key` to an in-memory `fetchedAhead: Set<string>`. It does not advance `contiguousAcceptedSeq[d]` and raises no `missing-update` warning, even if it arrives out of order (`seq = 5` before `seq = 4`); the next `list` advances the cursor as in R2, skips keys in `fetchedAhead` (counting them as accepted), prunes `fetchedAhead` entries once `poller:cursor:<d>` passes them, and only then reports gaps.
    *   `${vaultId}/snapshots/manifest/<d>/<n>`: skips if `<n>` is at or below the cached manifest sequence for `<d>`; otherwise downloads, decrypts, and verifies the owner-signed manifest envelope and merges it into the cached manifest view without re-fetching already-fetched docs.

#### 35. `src/core/live/rescue.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:**
    *   Maintains `LocalStore('meta', 'unconfirmed')` (schema in §7) from non-genesis records received live from other devices in bucket vaults, and exposes `hasPendingRescue(docId)` so `ContentFetcher.freeUpSpace()` keeps those docs fetched until confirmed or rescued.
    *   Crosses entries off via `confirmSpans(docId, records)` when any accepted batch carries verified records covering their span (wired through `createBatchPartsVerifier`).
    *   A timer every minute picks entries past `rescueAt`, relists the author's prefix, and if still uncovered, loads the doc (from `NoteStore` if evicted) and calls `uploader.buildRescueBatch` with one `rescueOf` part per doc.
    *   Skips authors removed above their cutoff (§7). Off in live-only vaults and when the bucket is unreachable.

#### 36. `src/core/sync/request-counter.ts` (Create) and `src/core/sync/diagnostics.ts` (Modify)

*   **Type / Scope:** Core modules.
*   **Proposed Changes:**
    *   `request-counter.ts`: `RequestCounter` decorator implementing `ObjectStore` (counting `put`/`delete` → `a`, `get`/`head` → `b`, `list` → `c` per UTC day into `LocalStore('meta', 'usage')`, schema in §11) plus `recordShortWrite(): Promise<void>` (`shortA++`) and `getUsageToday(): Promise<DailyUsage>` (resetting on UTC date rollover). Instantiated inside `src/core/sync-core.ts` around `ports.objectStore`.
    *   `diagnostics.ts`: `BackupStatus` gains `usageToday` (from `RequestCounter.getUsageToday()` plus the account estimate from heartbeats), `shortWritesToday`, and `peers` (state counts). `"Export diagnostics"` adds usage, peer states with failure reasons, rescue counts, `rescue-part-dropped` counts, dropped live payloads by reason, held-only counts for removed devices, and record counts.

#### 37. `src/ui/components/sync/Usage.svelte` (Create); `src/ui/components/views/SyncView.svelte`, `src/settings.ts`, `src/bootstrapper.ts` (Modify)

*   **Type / Scope:** UI and composition.
*   **Proposed Changes:**
    *   `Usage.svelte`: today's requests per class against the caps, with a warning style at ≥ 80%.
    *   `SyncView.svelte`: mounts `Usage.svelte`.
    *   `settings.ts`: the Doorbell subsection with the `doorbell` toggle, `doorbellDownloadBudget`, `rescueDelayMinutes`, and the class caps.
    *   `bootstrapper.ts`: instantiate `NostrClient` in bucket mode and pass it as `ports.doorbell` (`RequestCounter` wrapping lives inside `src/core/sync-core.ts`, item 33).

#### 38. Tests for M9 (Create, plus listed updates)

*   **Type / Scope:** Unit, adapter, and simulation tests.
*   **Proposed Changes:**
    *   `tests/core/doorbell.test.ts`: round trip; wrong key cannot decrypt; non-member ring ignored; non-owner `'manifest'` ring ignored; own ring ignored; wrong `vaultId`/`epoch`, stale `at`, and malformed `key` (per-kind patterns for `'batch'`, `'manifest'`, `'member'`, `'heartbeat'`) ignored; `'member'` ring dispatches to `memberLogStore.fetchKey`; a second ring from one sender within 2 s does not fetch; heartbeat marks `via-backup` and carries `{ b, c }`; flag off sends nothing.
    *   `tests/core/write-budget.test.ts`: the primary rule at D = 2, 3, 4 and at the 80% line; fallback with no heartbeats; budget exhausted falls back to 10 s / 60 s; UTC reset.
    *   `tests/core/poller-fetch-key.test.ts`: out-of-order batch `fetchKey` does not move `contiguousAcceptedSeq` or warn; the next `list` skips fetched keys and prunes `fetchedAhead`; manifest `fetchKey` verifies and merges newer owner manifests and skips already-seen sequence numbers.
    *   `tests/core/rescue.test.ts`: confirmed entries are crossed off, including by another device's rescue; `hasPendingRescue` prevents eviction before confirmation; an unconfirmed entry past `rescueAt` triggers a relist then a rescue; the author's later batch is ignored by Loro as a duplicate; a removed author's records above the cutoff are never rescued by the timer; a reader skips a rescue part whose author was removed concurrently without quarantining the rescuer's batch.
    *   `tests/core/request-counter.test.ts`: classes counted correctly; `recordShortWrite()` increments `shortA`; `getUsageToday()` resets at UTC rollover; wired automatically by `createSyncCore`.
    *   `tests/adapters/nostr-client.test.ts`: per-session secp256k1 key generation, kind `25050` event signing and `#t` filter subscription, publish/subscribe round-trip, and reconnect on resume against a mocked `SimplePool`.
    *   `tests/core/diagnostics.test.ts` (Modify): cover `usageToday`, `shortWritesToday`, `peers`, and the new redacted `"Export diagnostics"` R3 counters.
    *   `tests/sim/doorbell-rescue.test.ts`: the brief's M9 exit test. With `InMemoryNetwork` partitioned, two devices see each other's edits through doorbell and bucket within the simulated 2–5 s while the budget lasts. Killing the author right after a live send gets the edit to the bucket through rescue, credited to the author, and every device converges.

### Documentation

| File | Action | Rationale |
|---|---|---|
| `docs/designs/serverless-sync-r3.md` | Create | This design. |
| `docs/designs/serverless-sync-r3-spike.md` | Create | Spike results (items 1 and 28). |
| `docs/designs/serverless-sync-r2.md` | Modify | Add a line under Scope linking to R3. Note that the vault secret lives in R2 (D16) and R3 only derives keys from it. |
| `docs/designs/serverless-sync-design.md` | Modify | Add an R3 link under the status banner. |
| `README.md` | Modify | Live sync, LAN, live-only vaults (and their no-backup and no-recovery limits), doorbell (with privacy note and how to turn it off), TURN via `iceServersJSON`, presence and cursors, request usage, and the local cache reset needed to roll back to 0.3.0. |
| `src/core/README.md` | Modify | Add `live/` to the subdirectory contract. |
| `src/core/live/README.md` | Create | Contract: signed records on every path, one range signer, verify before import, no `obsidian` imports, transports are byte pipes. |
| `src/adapters/network/README.md` | Create | Nostr transport, LAN transport, Nostr doorbell client. |
| `archive/live-layer/README.md` | Create | Item 26. |
| `CHANGELOG.md` | Modify | 0.4.0: live sync, live-only vaults, doorbell, rescue, presence and cursors. |

### Verification Plan

*   **Compilation/Build:** `npm run build`.
*   **Static Analysis & Linting:** `npm run lint`. The `src/core/**` import ban (item 25) covers `src/core/live/**`: no `trystero`, `nostr-tools`, `ws`, or `@codemirror/*` imports in core.
*   **Unit Tests:** `npm test`, all new `tests/core/**` and `tests/adapters/**` files.
*   **Simulation / Property Tests:** `tests/sim/live.test.ts`, `tests/sim/live-only.test.ts`, `tests/sim/doorbell-rescue.test.ts`, with at least 200 `fast-check` runs per property and a fixed seed list. R1 and R2 simulation suites must still pass (G1–G19).
*   **Canonical corpus:** `tests/core/canonical.test.ts` runs as part of `npm test` on every CI run (catching any canonical-output change across `loro-crdt` upgrades).
*   **Node smoke test:** `npm run test:smoke` (`tests/smoke/core-smoke.ts`), extended so two `SyncCore`s connect over `InMemoryNetwork`, exchange a live edit, and verify records.
*   **Test Coverage Requirement:** ≥ 85% line coverage for `src/core/**` (excluding `src/core/testing/**`).
*   **Manual E2E (R3 exit):**
    1.  CUJ 14: desktop on home Wi-Fi and laptop on another network co-edit, with edits and cursors visible in < 5 s and `"Direct"` in the peer list.
    2.  CUJ 15: desktop and iPhone on one Wi-Fi with the router's internet unplugged sync through LAN.
    3.  CUJ 16: two phones on mobile data (no direct route) with `doorbell` on see edits 2–5 s after typing stops. With it off, edits arrive within 10–150 s (10–60 s write delay plus up to 90 s poll).
    4.  CUJ 17: force-quit the phone app right after a live send and keep the phone offline. The rescue batch appears in the bucket after 15–20 minutes, and History credits the phone.
    5.  CUJ 18: two laptops create and join a live-only vault on a LAN with no cloud account, including a 20 MB attachment.
    6.  CUJ 19: remove a collaborator during a live session. Their session closes, they cannot rejoin the room, and the remaining devices move to the new epoch with no user action.
    7.  Usage panel matches the B2 console's daily report within 10%.
    8.  `"Export diagnostics"` on the phone shows peer states, failure reasons, and record counts, with no note text or file names.

---

*Drafted with EGM*
