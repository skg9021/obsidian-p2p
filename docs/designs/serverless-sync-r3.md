# Serverless Sync R3: Live Sync Within Seconds, Doorbell, and Orphan Rescue

*   **Author:** skg9021
*   **Status:** Proposed
*   **Date:** 2026-12-21
*   **Revised:** 2026-12-30. Aligned with finalized R2: the vault secret, epochs, rotation, and sealing live in R2 (`src/core/members/crypto.ts`, R2 D16); owner-only compaction replaces countersigning (R2 D21–D22); bridge peers use counter `k` (R2 D18); R2 is `formatVersion: 1` (R2 D24), so R3 writes `formatVersion: 2` and `settingsVersion: 2`.
*   **Predecessors:** [serverless-sync-concepts-brief.md](serverless-sync-concepts-brief.md) (frozen; its Key Decisions win over the high-level design, except where R2/R3 Key Decisions state they are superseded), [serverless-sync-design.md](serverless-sync-design.md) (frozen high-level design), [serverless-sync-r1.md](serverless-sync-r1.md) (D1–D12), [serverless-sync-r2.md](serverless-sync-r2.md) (D13–D24). Decisions in R1 and R2 are inherited unless this doc says otherwise.
*   **Scope:** Release R3 = milestones M8–M9 of the brief's build plan. The vault secret and bucket encryption are in R2 (R2 D16). The rest of Phase 2 (encrypted readable mirror, hidden object names and sizes, DTLS fingerprint binding) is out of scope.

--------------------------------------------------------------------------------

## Overview

R1 and R2 sync every change through the bucket, so a change takes about 2 minutes to reach another device. R3 adds a **live layer** so that changes arrive within seconds whenever devices can reach each other, and makes the bucket path faster when they cannot. After R3:

*   **Direct sync within seconds.** Devices connect peer-to-peer over WebRTC. They find each other through free public **Nostr relays** (signaling only, no note text). On the same LAN they connect through the existing **local server**. Both paths feed one **transport-independent sync session**, so the merge and verification code does not care how bytes arrived.
*   **Same bytes, same rules.** Every live message carries **per-commit author signature records** checked against the R2 member log and peer-proof rules exactly like a bucket batch. Loro ignores duplicates, so an edit that arrives both live and from the bucket is applied once. There is no mode switch.
*   **Private signaling.** R2's **vault secret** (R2 D16) also derives the signaling password and the room name. R2's Remove already rotates the secret, so removal closes live access with no extra step. Every connection starts with a **signed challenge**, so a peer must prove it holds a member's device key before any data flows.
*   **Seconds through the bucket when a direct connection fails.** After each bucket write, a device publishes a tiny encrypted **doorbell** event on Nostr ("device X wrote file N"). Other devices fetch that one file at once instead of waiting for the 60 s poll. While collaborators are online but not directly connected, the write delay shortens. Both are behind the `doorbell` flag, default on (brief decision 18).
*   **Edits survive a phone that dies after a live send.** If a device's edit reached others live but never reached the bucket, a receiver uploads the author's original signed records after a delay (**orphan rescue**, brief decision 19). The edit stays credited to its author.
*   **Visible connection state.** Each peer shows "Direct", "LAN", "Via backup (slower)", or the reason it could not connect. Request counters show usage against the free tier.

## The Problem

After R2 the vault is correct, encrypted, shared, and backed up, but slow and fragile in specific ways:

1.  **Every change takes about 2 minutes (R1 D12).** Collaborators editing the same note see each other's changes in minutes, not seconds. This misses the collaboration latency goal in the high-level design (§3: "Collaboration: within seconds").
2.  **LAN sync has been off since R1.** The local server and WebRTC code are archived in `archive/live-layer/` (R1 D9). Two devices on the same desk with no internet do not sync at all.
3.  **A bucket-only path cannot be made faster for free.** Polling every few seconds breaks the free-tier request limits (high-level design §5: ~10,000 lists per device per day at 3 s). Seconds have to come from somewhere other than faster polling.
4.  **The old live code cannot be restored as it was.** It used the shared `secretKey` as room name, encryption password, and access control at once, with a fake salt (`security.ts`, deleted in R1). It sent unsigned Loro diffs that would bypass R2's member and peer-proof checks. It also used MQTT signaling (archived permanently, R1 D9).
5.  **A live edit can be lost if its author dies before uploading.** Once edits travel live, a phone can send an edit to the desktop and then be killed, lose signal for good, or be lost before its next bucket upload. Under R1's rule that each device uploads only its own changes, the edit then exists only on the desktop and never reaches the backup.
6.  **Live access must follow removal.** R2's Remove rotates the vault secret and quarantines later batches. A live layer keyed by anything else (such as the old shared `secretKey`) would let a removed device keep finding members through signaling and learn when they are online and their IP addresses.

**Proposed solution (R3):** Rebuild the live layer around one session protocol that carries signed per-commit records, starts every connection with a signed challenge, and derives its signaling keys from R2's rotating vault secret. Then add the Nostr doorbell, the adaptive write delay, and orphan rescue on top of the same records.

## Goals

R3 goals continue the numbering (R1 owns G1–G9 and R2 owns G10–G19; R3 must keep them passing).

*   **G20: Direct sync within seconds.** Two member devices on different networks that can connect directly see each other's edits to a fetched note in **< 5 s**. On the same LAN with no internet, the same holds through the local server.
*   **G21: Live data passes the same checks as bucket data.** Every live diff is accompanied by author-signed records checked against the R2 member state and peer-proof rules (G10) before import. Batches and live diffs produce the same Loro ops, so an edit that arrives on both layers is applied once. Harness exit: forged, foreign-peer, and removed-device records are never applied, whichever layer they arrive on.
*   **G22: Only members connect, and signaling is private.** Signaling uses a room name and password derived from R2's vault secret. Every connection starts with a signed challenge, and a peer that fails it is disconnected before any data is sent. R2's Remove rotates the vault secret, so the room changes automatically, and remaining members need no action.
*   **G23: Seconds through the bucket when direct connection fails.** With `doorbell` on, collaborators who cannot connect directly (for example, both behind carrier NAT) see each other's edits in about **2–5 s** through the bucket. With `doorbell` off, R1/R2 timing applies.
*   **G24: Live edits always reach the backup.** An edit that reached another member live but not the bucket is uploaded by a receiver after 15 minutes plus a random 0–5 minutes (configurable), with the author's original signature records, credited to the author. Harness exit: kill the author right after a live send, and the edit reaches the bucket and every device.
*   **G25: Stay within the free tier.** R3's extra bucket traffic (shorter write delays, rescue batches, doorbell heartbeats; doorbell fetches replace poll downloads one-for-one, so they add none) stays inside the B2 free daily limits for the R2 reference setup (3 devices). Request counters per class are shown, with a warning before a limit is reached.
*   **G26: Connection state is visible.** Each peer shows Direct, LAN, Via backup (slower), or a named failure reason (no route, challenge failed, not a member). The status bar shows whether the vault is live.
*   **G27: Mobile stays stable.** On mobile, the number of simultaneous live connections is capped. Connections resume after the app returns from the background. Live work never blocks the editor.

## Non-Goals

*   **Encrypted readable mirror, hidden object names/sizes, and DTLS fingerprint binding.** Phase 2. (Bucket encryption and data epoch keys are in R2, D16.) In R3, a member device acting as a malicious relay could in theory interfere with WebRTC signaling between other members. Outside relays cannot, because signaling is encrypted with the vault secret.
*   **A hosted TURN server.** Users who want seconds behind strict NATs can add their own TURN server through `iceServersJSON` (brief decision 3). The plugin ships none.
*   **MQTT signaling.** Archived permanently (R1 D9).
*   **Faster bucket polling.** Seconds come from the live layer and the doorbell, never from polling the bucket faster (brief decision 2).
*   **Per-folder permissions, agent identities, headless runner.** Unchanged from R2.
*   **Changing what a member can do.** R3 adds transports. It does not add roles, permissions, or trust beyond R2.

## Open Questions

*   **Canonical op encoding (M8 spike, blocking).** Check that `exportJsonInIdSpan` (or `exportJsonUpdates` limited to one peer range) on `loro-crdt@^1.21.1` gives the same JSON for the same ID range on every device, whatever the import order. Check that `export({ mode: 'updates-in-range', spans })` exports exactly the requested spans. Pin the normalizer (§3) against a test corpus committed to the repo. If per-range JSON is not stable, fall back to Alternative AT (signed envelopes) before M8 continues.
*   **Trystero Nostr strategy (M8 spike).** Confirm which current `trystero` version has the Nostr strategy, that its `password` option encrypts offers and answers, that relay URLs can be configured, and how its chunking limits data-channel messages.
*   **Relay behaviour for ephemeral events (M9 spike).** For the default relay list: whether they accept ephemeral kinds (20000–29999) from fresh keys without proof-of-work, their maximum event rate per key, and how fast they forward. Results set the default relay list and the heartbeat interval.

## Key Decisions

R3 decisions continue the numbering (R1 owns D1–D12, R2 owns D13–D24).

| # | Decision |
|---|---|
| D25 | Scope of this doc is R3 (M8–M9). The vault secret lives in R2 (R2 D16); R3 only derives signaling/doorbell keys from it and adds live-only bundle delivery. |
| D26 | **Live-only vaults are supported** (Q1). A vault can be created without a bucket. Its member log, invites, approvals, and vault secret travel over live sessions, and attachments use the restored transfer code. No backup, no offline sync, no owner snapshots, no cleanup. |
| D27 | **A removed device's live records above its cutoff are accepted only when an accepted record from a current member depends on them** (Q2). The member's signed `deps` frontier is the evidence; no separate vouch exists. Records that a member held but has not built on are not accepted elsewhere. Those devices diverge until the member edits that note again (its new edit then depends on them) or never, if it does not. This complements R2's bucket-level integer adoption (`adopts`, R2 §4). |
| D28 | **The short write delay runs inside a per-device daily budget** (Q3): 2 s after the last edit, at most 10 s during continuous typing, while the account-wide download budget allows; otherwise R1's 10 s / 60 s. |
| D29 | **Per-commit author signatures carried with plain Loro diffs** (Q4). Each local flush produces a signed record covering one `(doc, peer, counter range)` and the hash of its canonical op encoding. Any member verifies any range no matter who forwarded it. |
| D30 | **Signature records travel with ops on every path:** live diffs, bucket batch headers (from R3 on), rescue batches, and a records sidecar per owner snapshot. Ops written before R3 have no records. In bucket vaults they are fetched only from the bucket, never forwarded live. |
| D31 | **Presence and editor cursors are in R3** (Q5). They are ephemeral, sent only over authenticated sessions, never stored, and never sent over Nostr. |
| D32 | **Doorbell: a fresh Nostr key per session, with content encrypted under a key derived from the vault secret** (Q6). |
| D33 | **Live payloads for unfetched notes are dropped** (Q7), as in R1 D7. **Live-only vaults always keep a full copy.** |
| D34 | **Vault-secret epochs are defined by R2** (`secret-epoch` entries, R2 §3 rule 5 and §6). R3 adds no member-log op. The room follows the current epoch, so concurrent epochs resolve as in R2 and every device ends in the same room. |
| D35 | **Any owner device can approve a live-only invite.** The creating owner signs an invite record (`inviteId`, `tokenPublicKey`, role, person, expiry, and `inviteRoomKey` sealed to each owner device) and gossips it to owner peers only. Every owner device holding an unexpired record joins the invite room while Obsidian is open. The first approval appends `add` with `inviteId`, and other owners then drop the record. Joining still needs *some* owner device online at the same time as the invitee, because there is no bucket for leaving a request. |
| D36 | R3 writes `formatVersion: 2` with `minReaderVersion: 1` (R2 is format 1, R2 D24). R2 devices read R3 batches (they ignore `records`). R2 devices quarantine rescue batches as `foreign-peer` until updated, rather than entering read-only mode. |
| D37 | Transports: the internet uses Trystero's Nostr strategy, and the LAN uses the restored local server. Both carry one session protocol. MQTT stays archived (R1 D9). |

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
*   **Then:** Bob's device sees the owner online (heartbeat) with no direct session, so it uses the short write delay. Two seconds after Bob stops typing, his batch is written and the doorbell rings. The owner's device fetches that one file and shows the edit about 2–5 s after Bob stopped. The peer list shows `"Bob · Via backup (slower)"`.

### CUJ 17: Phone killed right after a live send

*   **Given:** Phone and desktop are connected directly. The phone's next bucket upload is 8 s away.
*   **When:** The user types a paragraph on the phone (it reaches the desktop live), and iOS kills the app and the phone stays off for a week.
*   **Then:** After 15–20 minutes the desktop relists the phone's prefix, sees the paragraph is not there, and uploads a rescue batch containing the paragraph's diff and the phone's original signature records. Every device credits the paragraph to the phone. When the phone returns and uploads its own outbox, the duplicate is ignored.

### CUJ 18: Live-only vault for two people on the same LAN

*   **Given:** Two laptops on one office network, no cloud account.
*   **When:** Alice clicks `"Create live-only vault"`, then `"Invite person"` for Carol, and Carol scans the QR while Alice's Obsidian is open.
*   **Then:** Carol's device pins `genesisHash` from the QR and joins the invite room. Alice sees `"Carol's laptop wants to join. Fingerprint …"` and approves. Carol's device receives the member log and sealed key ring over the session and downloads the full vault (with attachments) from Alice. From then on they sync whenever both are online. The Sync tab says `"Live-only: no backup"`.

### CUJ 19: Removing someone also closes live access

*   **Given:** Bob is an editor in a bucket vault and knows the current signaling room.
*   **When:** The owner removes Bob (R2 CUJ 11).
*   **Then:** The R2 steps already create a new vault-secret epoch for the remaining devices. Remaining devices move to the new room when they fold it, on their next poll or through any connected member. Bob's device can no longer find members through signaling. Any session Bob still had is closed when each member folds the `remove`. Any of Bob's edits that a current member already built on are accepted on every device, because that member's edit depends on them. Bob's edits that a member only held stay on that member's device.

## Technical Plan (Architecture)

### 1. Shape of the live layer

R3 adds a **session layer** in core (`src/core/live/`) and two **transports** as adapters. Transports only move bytes between two authenticated devices. All checks, merging, and storage stay in core.

```mermaid
flowchart TB
    subgraph Core["Core (src/core) - no obsidian imports"]
        SESS["live/session: handshake, gossip, catch-up, live stream"]
        REC["live/records: sign, canonicalize, verify-before-import"]
        CRY["members/crypto (R2) + live derivations & bundles"]
        DB["live/doorbell + write budget"]
        RES["live/rescue: unconfirmed list, rescue batches, dependency rule"]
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

**Data flow for a local edit (R3):** editor → disk bridge → note doc commit → the local-update callback hands the bytes to **two** consumers. (a) The R1 outbox, unchanged. (b) The **live flusher**: every 300 ms, or when the user switches docs, it closes the pending range per `(doc, peer)`, creates one signature record (§3), stores it in `LocalStore('sigs')`, and sends `live { docId, bytes, records }` to every connected session. The uploader later puts the same records into the batch header (D30).

**Data flow for a remote live edit:** a session receives `live` or `diff` → `verifyDiffBeforeImport` (§3) → the real doc imports it → records are stored → the disk bridge writes the file (R1). Payloads for unfetched docs are dropped (D33).

### 2. Signaling keys from the R2 vault secret (G22, D34)

*   **Secret, epochs, delivery, and rotation** are R2's (R2 D16, §3 rule 5, §6, §10): the key ring at `keys/secret/<epoch>/<recipient>` and in the grant, a new epoch on every Remove, and lowest-hash-wins on ties. R3 adds nothing to them in bucket vaults.
*   **Live-only vaults** have no bucket, so a `secret-bundle` message carries `{ epoch, sealed: Record<deviceId, bytes> }`, where each entry is the R2 key ring sealed with R2 `seal` (`src/core/members/crypto.ts`). It is gossiped over sessions and stored locally, and each device opens its own entry. `"Create live-only vault"` creates epoch 1 with R2's `createEpoch`, and R2's `removeMember` creates the next one; the only difference is delivery by bundle instead of `keys/secret/`.
*   **Derived keys** (HKDF-SHA256, `salt = utf8(vaultId)`), added to `src/core/members/crypto.ts` next to R2's `dataKey`:
    *   `roomId = base32(HKDF(secret, "op2p-room" ‖ u32be(epoch)))[0..26]`;
    *   `signalPassword = HKDF(secret, "op2p-signal" ‖ u32be(epoch))`, used as Trystero's `password`;
    *   `doorbellKey = HKDF(secret, "op2p-doorbell" ‖ u32be(epoch))`;
    *   `doorbellTag = hex(HMAC(secret, "op2p-doorbell-tag" ‖ u32be(epoch)))[0..32]`.
*   **Old room after rotation:** devices move to the new room when they fold the new epoch. For **30 days** they also join the old room, but there they only answer `secret-request` from devices that pass the challenge and are still active members (brief §R step 4).

### 3. Signature records (G21, D29, D30)

**Record:**

```text
SigRecord = {
  v: 1, canon: 1,               // record and canonicalizer versions
  deviceId, docId,
  peer: string,                 // u64 decimal
  start: number, end: number,   // counter range [start, end) of `peer` in `docId`
  deps: string[],               // frontier the range was built on ("counter@peer")
  opsHash: Uint8Array(32),      // sha256(canonicalOps(doc, peer, start, end))
  bridgeK?: number,             // when `peer` is a bridge peer (1 <= k <= 4096, R2 D18)
  createdAt: number,
  sig: Uint8Array(64)           // Ed25519 over "op2p-rec-v1" ‖ msgpack(all fields except sig)
}
```

**Canonical encoding** (`canonicalOps`, version `canon: 1`): take Loro's JSON for exactly the ID range (`exportJsonInIdSpan({ peer, counter: start, length: end - start })`), rewrite every peer reference into a fixed table order, sort object keys, encode numbers in their shortest form, and serialize as UTF-8 JSON. The normalizer is pinned and tested against a committed corpus. A future `canon: 2` would sit beside it, never replace it.

**Signing** (author): the live flusher (§1) signs one record per `(doc, peer)` range it closes. Ranges never span two flushes. Genesis ranges are not signed, because they are verified by content (R2 D18).

**Verify before import** (`verifyDiffBeforeImport(doc, bytes, records, memberState)`):

1.  `fork = doc.fork()`. `before = fork.version()`. `fork.import(bytes)`. `added = fork.version() − before`, as `(peer, start, end)` ranges.
2.  Every added range must be fully covered by records (or be a genesis range that passes R2's content check). Ranges that are only partly covered → reject the whole diff (`uncovered-range`).
3.  For each record:
    *   the signature is valid;
    *   the signer `deviceId` is in `memberState.activeDevices`, or is removed but the record passes the dependency rule (§6);
    *   `peer` belongs to the signer (`deriveMainPeer(publicKey)`, or `bridgePeer(publicKey, bridgeK)` with `1 <= bridgeK <= 4096`, per R2 §4);
    *   `canonicalOps(fork, peer, start, end)` hashes to `opsHash`.
4.  All pass → `doc.import(bytes)`, then `LocalStore('sigs').put` each record. Otherwise nothing is imported, and the diff goes to the R2 quarantine with the reason. In bucket vaults, the bucket path later delivers the ops in a batch that passes.

**Storage:** a new `LocalStore` store `'sigs'`, key `${docId}:${peer}:${start}`. About 150 bytes per record.

**Bucket batches from R3** carry `header.records: SigRecord[]` for every non-genesis range in `parts`. R2's verifier (R3 version) checks them with steps 2–3. **Snapshots:** the owner compactor (R2 §8) writes `snapshots/sigs/<docId>/<snapshotHash>` (enveloped `kind: 'sig-sidecar'`, `encryption: 'data-key'`), holding every record for ranges in the snapshot. The manifest entry gains `sigSidecar: sha256`. Only owners write sidecars, and readers accept them only from owner manifests (R2 D22). Ops with no record (written before R3) stay valid in the bucket path.

### 4. Session protocol (G20, G21, G22)

One protocol over any reliable, ordered byte channel. Messages are msgpack `{ t: string, ...fields }`, at most 16 KB per message, with larger payloads split as `{ t: 'part', id, i, n, bytes }`.

| Message | Purpose |
|---|---|
| `hello { vaultId, epoch, deviceId, publicKey, nonce(32), pluginVersion, formatVersion, mode: 'member' \| 'invite' }` | Opens the session. |
| `prove { sig }` | Ed25519 over `"op2p-hello-v1" ‖ vaultId ‖ epoch ‖ theirNonce ‖ myNonce ‖ myDeviceId ‖ theirDeviceId`. Each side checks the other is in `activeDevices` (or a pending invitee in `mode: 'invite'`). On failure: `bye { reason: 'not-member' \| 'bad-proof' \| 'wrong-epoch' }` and close. **No other message is accepted before both `prove` checks pass.** |
| `member-heads { heads }` / `member-entries { entries }` | Member-log gossip (R2 entries, envelopes unchanged). Runs first after `prove`, so removals spread at once. |
| `secret-request { epoch }` / `secret-bundle { epoch, sealed }` | Key-ring handover (§2). |
| `invite-record { entry }` | Live-only invite record, sent only between owner devices (D35). |
| `have { docs: Record<docId, versionVector> }` | Catch-up summary for this device's fetched docs (every doc in live-only vaults). |
| `diff { docId, bytes, records }` | Missing **recorded** ranges only, exported with `export({ mode: 'updates-in-range', spans })` on record boundaries. In bucket vaults, ranges without records are skipped. |
| `live { docId, bytes, records }` | New local commits (§1). |
| `presence { displayName, color, activeDocId?, typing }` / `cursor { docId, anchor, head }` | Ephemeral (§8). |
| `blob-have`, `blob-request`, `blob-chunk` | Attachment transfer, live-only vaults only (§9). |
| `bye { reason }` | Clean close, with a reason shown in the peer list. |

**On connect:** `hello`/`prove` → `member-heads` → epoch check (`secret-request` if behind) → `have` → `diff`s both ways → `live` stream plus presence. One session per peer device: if LAN and WebRTC both connect to the same device, keep LAN and close the other.

**Backpressure:** if a session's send queue exceeds 2 MB, pause `diff` sending for it and keep `live` flowing.

### 5. Transports (G20, G26, G27, D37)

*   **`PeerTransport` port:** `start(room: { id, password }) → void`, `stop()`, `onConnection(cb: (conn: PeerConn) => void)`. `PeerConn { kind: 'direct' | 'lan'; send(bytes); onMessage(cb); onClose(cb); close(reason) }`.
*   **Internet (`nostr-transport.ts`):** Trystero's Nostr strategy with `appId: 'op2p'`, `roomId`, `password: signalPassword`, relay URLs from the `nostrRelays` setting (default list fixed by the spike), and ICE servers from `iceServersJSON` (default: public STUN). Rewritten from the archived `trystero-adapter.ts`.
*   **LAN (`lan-transport.ts`):** the archived `local-server.service.ts`, `lan-discovery.service.ts`, and `local-network-host-election.service.ts` restored under `src/adapters/network/lan/`, carrying `PeerConn` bytes. The room is announced by `roomId` only. Mobile devices are clients only.
*   **Connection policy:** connect to every active member device seen in the room, up to `maxLivePeers` (default 8 on desktop, 3 on mobile), preferring owners and the person's own devices. On `visibilitychange` to hidden on mobile, close all sessions and stop transports. On visible, restart and reconnect. Catch-up (`have`/`diff`) covers the gap.

### 6. Removal over the live layer: the dependency rule (D27, Q2)

*   R2's batch-level cutoff (`removed[deviceId].cutoff`) and integer batch adoption (`adopts`, R2 §4) stay, and already cover a removed device's batches that a member imported from the bucket. This rule covers records received **live**. A removed device's record is accepted directly **only** by a device that has not yet folded the `remove`.
*   **Rule.** After folding the `remove` for device R, a device accepts R's record `(peer, start, end)` only if, in the same diff or batch (or already stored), there is an accepted record from a current member whose signed `deps` frontier covers it: `frontiersToVV(member.deps)[peer] >= end`, computed on the verification fork. Both records are imported together.
*   **Delivery.** A member whose records depend on R's ops sends R's ranges and records with its own. Over live, `exportRecordedSpans` includes them automatically, because the receiver lacks them. In bucket vaults, the uploader attaches R's ranges and records that its own parts depend on and that R's batches up to `effectiveCutoff[R]` do not contain, as an extra part marked `rescueOf: R`.
*   **Accepted divergence.** R's records that a member held but has not built on are not accepted elsewhere. That member keeps R's text, and the others do not, until the member next edits that note. Its new edit then depends on R's ops, and the rule applies. Diagnostics count `"edits from removed devices held only here"`.
*   A member cannot forge R's signature, so the rule can only admit real edits by R that a member actually imported before folding the removal.

### 7. Orphan rescue (G24, brief E2)

*   **Unconfirmed list** (`LocalStore('meta', 'unconfirmed')`): every record received **live** from another device, stored as `{ recordHash, author, receivedAt }`. Entries are crossed off when a bucket batch from that author lists the record hash in `header.records`.
*   **Rescue:** an entry older than `rescueDelayMinutes` (default 15) plus a random 0–5 minutes, while online with bucket access, triggers a relist of the author's prefix. If the record is still missing, the device writes `updates/<myDeviceId>/<seq>` with header `rescueOf: authorDeviceId`, `parts` = diffs for exactly those ranges, and `records` = the author's records.
*   **Readers:** the outer envelope is checked (the rescuer is an active member). Each record is checked against its **author** (§3, step 3). History credits the author. Duplicates from the author's own later batch are ignored by Loro.
*   Records of an author above its removal cutoff are never rescued by the timer. They travel only under the dependency rule (§6). Live-only vaults: rescue is off.

### 8. Presence and cursors (D31)

*   `presence` is sent on connect, every 15 s, and on change: display name and colour from the R2 person, the active doc ID (only for docs the receiver can see; names are resolved locally), and whether the user is typing.
*   `cursor` is sent when the selection changes, throttled to 100 ms, only for fetched docs: `anchor` and `head` as encoded Loro cursors (`LoroText.getCursor(pos)`), resolved on the receiver with `getCursorPos`.
*   Rendering: the restored `cursor-extension.ts` (CodeMirror decorations: a coloured caret plus a name label that fades after 3 s idle). It is wired through an `EditorPort` extension in the Obsidian adapter.
*   Nothing is stored or sent over the doorbell. Settings `sharePresence` (default on) and `showCursors` (default on).

### 9. Live-only vaults (D26, D33, D35)

*   **Creation:** `"Create live-only vault"` generates `vaultId`, writes the genesis member entry (R2 `createVault` without an `ObjectStore`), pins `genesisHash`, offers the recovery key (R2 D19), creates secret epoch 1 (R2 `createEpoch`, delivered as a bundle), and turns on `keepFullCopy` permanently.
*   **Member log:** R2 `MemberLogStore` keeps the local copy. Sessions gossip it (§4). Fold rules and `genesisHash` pinning are unchanged.
*   **Invite:** the QR carries `{ v: 2, type: 'live-invite', vaultId, genesisHash, inviteId, token: T /* Ed25519 seed, R2 §7 */, inviteRoomKey (32 bytes), relays }`. The creating owner device signs an invite record (carrying `tokenPublicKey`) and gossips it to owner peers (D35). Every owner device holding an unexpired record joins the invite room (`roomId`/`password` derived from `inviteRoomKey`) while Obsidian is open. The invitee pins `genesisHash`, joins the same room, sends `hello { mode: 'invite' }` with `proof = ed25519.sign(publicKey ‖ utf8(inviteId), T)`, and the owner approves in the R2 modal. The owner then appends `add`, sends `member-entries` and a `secret-bundle` sealed to the new device, and both leave the invite room. The new device verifies the member log against `genesisHash`, joins the vault room, and catches up (`have`/`diff` for every doc, plus attachments).
*   **Attachments:** `live/transfer.ts`, rebuilt from the archived `file-transfer.service.ts`, `chunk-engine.service.ts`, and `asset-prober.service.ts` on top of the session. 64 KB chunks, resume by chunk index, verified against `blobHash` (sha256), stored under R1's blob path on disk. On mobile: one transfer at a time, files over 50 MB skipped with a notice (brief §B).
*   **Removal:** the `remove` and the new `secret-epoch` are gossiped. The owner sends a `secret-bundle` for the new epoch to every connected member, and members forward it (it is sealed per device).
*   **Not available:** backup, offline sync, owner snapshots, cleanup, `"Check bucket"`. The Sync tab shows `"Live-only: no backup. Edits reach other devices only while both are online."`

### 10. Doorbell and write budget (G23, G25, D28, D32)

*   **Nostr client** (`nostr-client.ts`): `nostr-tools` for event signing and a relay pool. It holds a fresh secp256k1 key for each app session.
*   **Event:** ephemeral kind `25050`, tags `[["t", doorbellTag]]`. The content is base64 of `nonce(24) ‖ XChaCha20-Poly1305(doorbellKey, msgpack(Ring))`, where `Ring = { deviceId, kind: 'batch' | 'manifest' | 'member' | 'grant' | 'heartbeat', key?, seq?, at, sig }` and `sig` = Ed25519 by the device key over the other fields.
*   **Publish:** after every successful bucket write (batch, manifest, member entry, grant), and a `heartbeat` every 5 minutes while in the foreground.
*   **Subscribe:** filter `{ kinds: [25050], "#t": [doorbellTag], since: now − 60 }`. On a ring, the device decrypts it, checks `sig` and membership, ignores its own rings, and for `batch`, `manifest`, or `member` calls `get(key)` at once and processes it as the poller would (R1/R2 checks). Fetched keys are remembered so the next list skips them. The 60 s poll stays as the backstop.
*   **Peer state `"Via backup"`:** an active member device whose heartbeat arrived in the last 10 minutes but which has no session.
*   **Short write delay:** the uploader uses 2 s idle / 10 s max **only if** (a) `doorbell` is on, (b) some member device is `"Via backup"`, and (c) `shortWritesToday < floor(doorbellDownloadBudget / (D × (D − 1)))`, where `D` = member devices seen in heartbeats today (at least 2) and `doorbellDownloadBudget` defaults to 1,500 (part of B2's 2,500 Class B per day). Otherwise it uses R1's 10 s / 60 s. The counter resets at UTC midnight.

### 11. Request counters and connection state (G25, G26)

*   **Counting `ObjectStore` wrapper** (`sync/request-counter.ts`): counts per UTC day by class: A (`put`, `delete`), B (`get`, `head`), C (`list`). Kept in `LocalStore('meta', 'usage')`. Each heartbeat carries `{ b, c }` counts for today, so every device can show an account-wide estimate. Warning at 80% of `classBDailyCap` / `classCDailyCap` (default 2,500 each, editable for other providers).
*   **Peer list** in the Sync tab: each member device with name, person, and one state: `Direct` / `LAN` / `Via backup (slower)` / `Offline` / `Failed: <reason>` (`no route`, `not a member`, `bad proof`, `wrong epoch`, `relay unreachable`), plus the active note from presence.
*   **Status bar:** `"Live · 2"` (sessions open), `"Backup only"`, or `"Live-only · 0 online"`.

### 12. Settings, format, and ports

*   **Settings (`settingsVersion: 2`; R2's schema counts as 1):** `liveEnabled: true`, `lanEnabled: true`, `nostrRelays: string[]`, `iceServersJSON: ''`, `doorbell: true`, `doorbellDownloadBudget: 1500`, `rescueDelayMinutes: 15`, `maxLivePeers` (8 on desktop / 3 on mobile), `sharePresence: true`, `showCursors: true`, `classBDailyCap: 2500`, `classCDailyCap: 2500`, and `vaultMode: 'bucket' | 'live-only'` (fixed at creation).
*   **Format (D36):** `FORMAT_VERSION = 2`, `MIN_READER_VERSION = 1`. Header gains `records?` and `rescueOf?`. New kind `sig-sidecar` (with `encryption: 'data-key'`).
*   **Ports:** `PeerTransport` and `PeerConn` (§5), `DoorbellPort { publish(tag, content), subscribe(tag, cb) }`. `StoreName` gains `'sigs'`. `EditorPort` gains `onSelectionChange(cb)` and `renderRemoteCursors(docPath, cursors)`.

## Alternatives Considered

The system-wide alternatives are in [serverless-sync-r1.md](serverless-sync-r1.md) (A–V) and R2's decisions in [serverless-sync-r2.md](serverless-sync-r2.md) (W–AR). This section covers decisions specific to R3.

### Vault modes and attachments

#### Alternative AS: Bucket required, with the live layer only speeding things up (instead of D26)

*   **Pros:** Smallest R3. Membership has one source of truth. Every live edit is also backed up.
*   **Cons:** Users without a cloud account cannot use the plugin at all. Brief decision 20 (attachments over the live layer when there is no bucket) never applies.
*   **Reason for Rejection:** Rejected by author: LAN-only and no-cloud use must work.

#### Alternative AU: Bucket required, with attachments also travelling between connected peers

*   **Pros:** Faster attachment transfer on a LAN, with no new membership paths.
*   **Cons:** Reverses brief decision 20 ("bucket only when a bucket is set up") for bucket vaults. Two attachment paths to test in the same vault.
*   **Reason for Rejection:** Rejected by author in favour of full live-only vaults. Bucket vaults keep attachments bucket-only.

### Catch-up and authorship

#### Alternative AT: Exchange the original signed envelopes (instead of D29)

*   **Pros:** Simple to verify (one signature per envelope), and needs no canonical op encoding.
*   **Cons:** Every device keeps a full payload copy of history in live-only vaults. A new device replays every envelope when it joins.
*   **Reason for Rejection:** Rejected by author: storage and join time grow without limit. **Kept as the fallback** if the canonical-encoding spike fails (Open Questions).

#### Alternative AV: Bucket for catch-up, and live-only vaults trust diffs signed by the sender

*   **Pros:** Simplest and fastest catch-up. Storage stays bounded.
*   **Cons:** In live-only vaults, a member can forge ops credited to others, or leave ops out, without anyone detecting it. The snapshot-trust problem from R2 comes back.
*   **Reason for Rejection:** Rejected by author: authorship must be verifiable by any member.

#### Alternative AW: Restore the old peer protocol (`sync-orchestrator.ts`, `n-push`)

*   **Pros:** The code exists in git history.
*   **Cons:** Sends unsigned Loro diffs, bypassing R2's member and peer-proof checks. Tied to `secretKey`, leader election, and `n-reset` (which threw away history).
*   **Reason for Rejection:** Rejected by author: incompatible with G21 and with the R1 removals.

### Removal

#### Alternative AX: Push the removal at once over live connections and accept the remaining risk (instead of D27)

*   **Pros:** Simple. The window shrinks to seconds for connected members.
*   **Cons:** Members that are offline or not connected still have the window, and hitting it causes permanent divergence.
*   **Reason for Rejection:** Rejected by author: devices must never stay stuck.

#### Alternative AY: Push the removal at once, plus the dependency rule

*   **Pros:** Smallest window and no divergence.
*   **Cons:** The most code. Both mechanisms need tests.
*   **Reason for Rejection:** Rejected by author in favour of the dependency rule alone. Gossiping `member-heads` first in every session (§4) already spreads removals quickly to connected members, without a separate push mechanism.

### Bucket speed and cost

#### Alternative AZ: Keep R1's 10 s / 60 s writes and let the doorbell remove only the poll wait (instead of D28)

*   **Pros:** No extra bucket cost. Simplest.
*   **Cons:** About 10–15 s through the bucket instead of 2–5 s.
*   **Reason for Rejection:** Rejected by author: collaborators behind carrier NAT should get a few seconds while the budget allows.

#### Alternative BA: Carry small encrypted edits inside the doorbell event

*   **Pros:** About 1–3 s with no extra bucket requests.
*   **Cons:** Note content, although encrypted, passes through public relays, which reverses the high-level design's "note text never goes over Nostr". A leaked vault secret would expose recorded relay traffic. Relay size and rate limits vary.
*   **Reason for Rejection:** Rejected by author: note content stays off public relays.

#### Alternative BB: Poll the bucket every few seconds

*   **Pros:** No Nostr dependency for speed.
*   **Cons:** About 10,000 lists per device per day, far over free-tier limits (high-level design §5).
*   **Reason for Rejection:** Rejected by author (brief decision 2).

### Doorbell privacy

#### Alternative BC: Nostr key derived from the device key (instead of D32)

*   **Pros:** A stable key is less likely to be throttled by relays.
*   **Cons:** Relays can link one device's activity over months and across secret rotations.
*   **Reason for Rejection:** Rejected by author: relays must not be able to profile a device.

#### Alternative BD: Plaintext doorbell content, tag derived from the vault ID

*   **Pros:** Least code, and it works without the vault secret.
*   **Cons:** The vault ID is not secret, so anyone who knows it, including a removed member, can watch activity.
*   **Reason for Rejection:** Rejected by author: activity must stay private.

### Presence

#### Alternative BE: Presence only, without editor cursors (instead of D31)

*   **Pros:** No CodeMirror extension and no cursor encoding.
*   **Cons:** Co-editors cannot see where others are typing.
*   **Reason for Rejection:** Rejected by author: cursors are part of live collaboration.

#### Alternative BF: No presence or cursors in R3

*   **Pros:** Smallest R3.
*   **Cons:** Live collaboration without any sign of who is there.
*   **Reason for Rejection:** Rejected by author.

### Unfetched notes

#### Alternative BG: Fetch an unfetched note from a connected peer when it is opened (instead of D33)

*   **Pros:** Faster opens on a LAN. Live-only phones could hold part of the vault.
*   **Cons:** A new request/response path. In live-only vaults, a note cannot be opened while no peer that holds it is online.
*   **Reason for Rejection:** Rejected by author: live-only vaults keep a full copy, and bucket vaults keep R1's fetch path.

#### Alternative BH: Keep live payloads for unfetched notes in a bounded local cache

*   **Pros:** Fewer downloads for a note opened soon after edits arrived.
*   **Cons:** The same storage-for-little-benefit trade that R1 rejected (R1 Alternative S). Still needs a snapshot to apply to.
*   **Reason for Rejection:** Rejected by author.

### Signaling and transport security

#### Alternative BI: Keep MQTT signaling alongside Nostr

*   **Pros:** Existing code, and a second signaling path when Nostr relays are unreachable.
*   **Cons:** Doubles the transport surface to test. MQTT used the old `secretKey` scheme.
*   **Reason for Rejection:** Rejected by author (R1 D9, which supersedes brief decision 4's "archive behind the interface").

#### Alternative BJ: Bind the DTLS fingerprint in the live handshake in R3

*   **Pros:** Protects against a member device acting as a malicious relay.
*   **Cons:** Requires reaching into Trystero's WebRTC internals.
*   **Reason for Rejection:** Rejected by author (brief §D+G: deferred to Phase 2. Encrypted signaling already blocks outside relays).

#### Alternative BK: Ship a hosted TURN server

*   **Pros:** Seconds-level sync even when both sides are behind strict NATs.
*   **Cons:** Costs money and is a hosted service.
*   **Reason for Rejection:** Rejected by author (constraint: \$0, no hosted service). Users can configure their own through `iceServersJSON`.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security & Privacy.**
    *   **What R3 adds:**
        *   Only active member devices can hold a session. `prove` comes before any data, and is re-checked whenever the member log changes.
        *   Every live op is checked against its author's signature (D29), the same way on both layers.
        *   Signaling is encrypted, and room names are unlinkable without the vault secret.
        *   Removal rotates the secret (G22, via R2).
        *   Doorbell events reveal only a random key, an opaque tag, a size, and timing (D32).
        *   Presence and cursors never leave authenticated sessions.
    *   **What stays open:**
        *   WebRTC connections are not bound to a DTLS fingerprint until Phase 2. A malicious **member** device that relays signaling could in theory interfere with two other members' connection.
        *   Live-only vaults have no backup, so data that exists only on lost devices is gone.
        *   A leaked vault secret lets the holder join signaling rooms and read doorbell timing, but not connect (the challenge fails). Together with the bucket credential, it also decrypts bucket objects of the epochs it covers (R2 D16).
        *   Public relays and STUN servers see IP addresses, as with any WebRTC app.
*   **Performance & Latency.**
    *   Direct and LAN: < 5 s edit-to-screen (G20). Live flush every 300 ms, plus network time, plus verification (one fork import and one Ed25519 check per record).
    *   Via the bucket with doorbell: about 2–5 s while the write budget lasts, otherwise ≤ ~15 s (10 s write + fetch). Without doorbell: R1/R2 timing.
    *   Joining a live-only vault: one diff per doc plus one verification per record. At about 0.5 ms per record on a phone, 20,000 records ≈ 10 s of verification.
*   **Request budget (B2 free tier, R2 reference of 3 devices).**
    *   Lists (Class C): unchanged from R2 (≈ 2,080–2,110/day). Doorbell fetches use `get`, not `list`.
    *   Downloads (Class B): doorbell fetches replace poll downloads one for one. Short-delay writes add at most `doorbellDownloadBudget` = 1,500 downloads per account per day (D28). Sidecars add one `get` per note fetch. The rest of the Class B allowance covers R2's normal downloads (~200–600 a day for 3 devices) with headroom.
    *   Writes (Class A, free on B2): short-delay writes add up to 250 a day per device at 3 devices.
    *   Nostr: one heartbeat per device per 5 minutes and one ring per bucket write. No bucket cost.
*   **Storage.**
    *   Signature records: about 150 bytes each, one per live flush with changes. A typical day of writing produces a few thousand records per device (< 1 MB). A worst case of continuous typing all day is about 15 MB per device per day.
    *   Live-only vaults store the full vault (D33) plus all records.
    *   Bucket vaults keep records in batch headers and snapshot sidecars, and cleanup removes them with their objects (R2 §9).
*   **Rollout & Rollback.**
    *   R3 is `0.4.0`, the first upgrade of a published release, so it carries a real settings migration: `settingsVersion` 1 (R2) → 2 adds the live settings with `vaultMode: 'bucket'` for existing vaults.
    *   R2 devices keep working in an R3 vault: they read R3 batches, ignore `records`, quarantine rescue batches until updated, and stay on bucket timing (D36).
    *   Live-only vaults need R3 on every device.
    *   Rollback to R2 is possible for bucket vaults: live features stop, and nothing in the bucket breaks.

## Risks & Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| **Canonical encoding differs across devices or Loro versions** | Valid records fail verification, and live sync falls back to the bucket (or stops, in live-only vaults). | M8 opens with the blocking spike. A pinned normalizer with a `canon` version, a committed corpus tested in CI on every Loro upgrade, and a fallback to Alternative AT if the spike fails. |
| **Too many records** (continuous typing) | Storage and join verification grow. | One record per flush per `(doc, peer)`, never per keystroke. `"Export diagnostics"` includes record counts. Record consolidation is listed in Future Improvements. |
| **Relays drop ephemeral events from fresh keys** | Doorbell rings are lost. | Configurable relay list from the M9 spike. The 60 s poll stays as backstop. Rings are best-effort by design. |
| **Live-only vault loses its only up-to-date device** | Edits that exist only there are lost. Membership can lag. | The Sync tab always says `"Live-only: no backup"`. The recovery key (R2 D19) covers owner loss. `"Add a bucket later"` is listed in Future Improvements. |
| **Live-only invites need an owner device online** (D35) | Joining waits until some owner device's Obsidian is open with the invite room joined. | Any owner device holding the gossiped invite record can approve. The invite modal says so. Invites stay valid for 24 hours. |
| **Divergence from a removed device's held-but-unused edits** (D27) | A member that received a removed device's edit just before learning of the removal, and never edits that note again, keeps text the other devices do not have. | Accepted by author. Gossiping `member-heads` first narrows the window. Diagnostics count such edits per device. The divergence check (R2 G18) flags affected notes in bucket vaults. |
| **Dependency rule abuse by a member** | A member can deliberately build on a removed device's edits it received, so they spread. | The member cannot forge the removed device's signature. The member's own edit carries its name. Accepted under the R2 trust model. |
| **Mobile WebView memory with many sessions** | The app is killed. | `maxLivePeers = 3` on mobile, transfer limits of 50 MB and one at a time (live-only), sessions closed in the background. |
| **Malicious member relaying signaling** (no DTLS binding) | Could interfere with a WebRTC connection between two other members. | Accepted until Phase 2 (brief). The signed challenge still stops a non-member from completing a session. |
| **Two owners create the same secret epoch** | Devices could split across two rooms. | Resolved in R2 (§3 rule 5): the lowest hash wins, and an owner creates a new epoch if the winner's recipients do not match `activeDevices`. The room follows the epoch. |

--------------------------------------------------------------------------------

## Additional Resources

*   [serverless-sync-concepts-brief.md](serverless-sync-concepts-brief.md): §B (attachments), §D+G (signed challenge, vault secret, DTLS deferral), §E1 (doorbell), §E2 (orphan rescue), §R (secret rotation), Build plan M8–M9.
*   [serverless-sync-design.md](serverless-sync-design.md): §3 (latency constraints), §5 (two layers, NAT traversal, request budget), §7 (handshakes).
*   [serverless-sync-r1.md](serverless-sync-r1.md): D2/D7 (content on demand), D9/D10 (archived live layer), the R1 envelope and batch format.
*   [serverless-sync-r2.md](serverless-sync-r2.md): member log, vault secret and encryption (D16, §6), peer proofs (D18), sealing, quarantine, owner snapshots (D21, D22), adoption, removal.
*   `archive/live-layer/`: the archived Trystero adapter, local server, LAN discovery, file transfer, chunk engine, asset prober, presence, and cursor extension, used as reference.
*   Nostr NIP-01 (events, filters) and NIP-16/NIP-01 ephemeral event range 20000–29999. Trystero Nostr strategy documentation. Loro `exportJsonInIdSpan`, `export({ mode: 'updates-in-range' })`, `fork`, `getCursor` / `getCursorPos`.

## Future Improvements

*   **Record consolidation:** an author re-signs one record covering a long finished range (for example a day), so peers can replace many small records with it.
*   **Add a bucket to a live-only vault:** upload the member log, a first full set of batches with records, and `vault.json`, then switch `vaultMode` to `bucket`.
*   **Signature-checked snapshots:** use snapshot sidecars to let any device check that every op in a snapshot was signed by a member, which would let non-owner devices compact again (reversing R2 D21) without countersigning.
*   **DTLS fingerprint binding** (Phase 2).
*   **Fetch an unfetched note from a connected peer** (Alternative BG), if partial copies become important for live-only phones.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Work is ordered by milestone. Each milestone passes `npm run build`, `npm run lint`, `npm test`, `npm run test:smoke`, and its exit test. Paths are relative to the repo root and assume R1 and R2 have landed as designed. Items marked *(restore)* start from a file in `archive/live-layer/` and rewrite it to the new contracts. They are never copied in as they are.

### M8: Live layer (session, records, live key derivations, transports, presence, live-only vaults)

#### 1. `docs/designs/serverless-sync-r3-spike.md` (Create)

*   **Type / Scope:** Documentation.
*   **Proposed Changes:** Results of the canonical-encoding spike (blocking), the Trystero Nostr spike, and the relay spike (M9). Record the corpus location, the chosen Trystero version, and the default relay list. If the canonical spike fails, update D29/§3 to Alternative AT before continuing.

#### 2. `package.json` and `esbuild.config.mjs` (Modify)

*   **Type / Scope:** Build configuration.
*   **Proposed Changes:**
    *   Add `trystero` (the version with the Nostr strategy, from the spike). In M9, add `nostr-tools`.
    *   Re-add `@codemirror/state` and `@codemirror/view` as dev dependencies, marked `external` in esbuild (Obsidian provides them at runtime).
    *   Add an alias so only `trystero/nostr` is bundled.
    *   Bump `version` to `0.4.0` in the release commit (with `manifest.json` and `versions.json`).

#### 3. `src/core/ports.ts` (Modify)

*   **Type / Scope:** Core interfaces.
*   **Proposed Changes:**

    ```ts
    export type StoreName = 'notes' | 'bases' | 'outbox' | 'meta' | 'logs' | 'sigs';

    export interface PeerConn {
      readonly kind: 'direct' | 'lan';
      send(bytes: Uint8Array): void;
      onMessage(cb: (bytes: Uint8Array) => void): void;
      onClose(cb: (reason: string) => void): void;
      close(reason: string): void;
    }
    export interface PeerTransport {
      start(room: { id: string; password: Uint8Array }): Promise<void>;
      stop(): Promise<void>;
      onConnection(cb: (conn: PeerConn) => void): void;
      onError(cb: (reason: 'relay-unreachable' | 'no-route' | string) => void): void;
    }
    export interface DoorbellPort {                        // M9
      publish(tag: string, content: string): Promise<void>;
      subscribe(tag: string, cb: (content: string) => void): () => void;
    }
    export interface EditorPort {                           // R1 + R3 additions
      ignoreNext(path: string): void;
      isEditorOpen(path: string): boolean;
      onSelectionChange(cb: (path: string, anchor: number, head: number) => void): () => void;
      renderRemoteCursors(path: string, cursors: Array<{ deviceId: string; name: string; color: string; anchor: number; head: number }>): void;
    }
    ```

    `ObjectStore` becomes optional in `SyncCore` ports (absent in live-only vaults).

#### 4. `src/core/testing/in-memory-transport.ts` (Create)

*   **Type / Scope:** Test double.
*   **Proposed Changes:** An `InMemoryNetwork` that pairs `PeerConn`s between simulated devices in the same room. Fault hooks: `drop(p)`, `delay(ms)`, `partition(deviceA, deviceB)`, `disconnect(deviceId)`. Room membership is keyed by `roomId` and `password`, so a device on the wrong epoch never connects. The R1 harness gains `network: InMemoryNetwork`.

#### 5. `src/core/live/canonical.ts` (Create)

*   **Type / Scope:** Core module (pure).
*   **Proposed Changes:** `canonicalOps(doc, peer, start, end, canon = 1) → Uint8Array`, as in §3. It throws `UnsupportedCanon` for unknown versions. Test corpus: `tests/fixtures/canonical/*.json` (inputs as Loro updates, expected canonical bytes).

#### 6. `src/core/live/records.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:**
    *   `signRecord(identity, doc, docId, peer, start, end, deps, bridgeK?) → SigRecord`;
    *   `recordHash(r)`;
    *   `RecordStore` over `LocalStore('sigs')` with `put`, `rangesFor(docId)`, `coveringRecords(docId, spans)`;
    *   `verifyDiffBeforeImport(doc, docId, bytes, records, memberState) → { ok: true } | { ok: false; reason: 'uncovered-range' | 'bad-signature' | 'not-member' | 'foreign-peer' | 'ops-mismatch' | 'unsupported-canon' }`;
    *   `exportRecordedSpans(doc, docId, theirVersion) → { bytes, records }`, which exports only ranges with records, on record boundaries.

#### 7. `src/core/live/flusher.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:** Subscribes to local updates per doc (alongside the R1 outbox). Every 300 ms, or on a doc switch, it closes the open range per `(doc, peer)` (including bridge peers, carrying their `k`), signs one record, stores it, and emits `{ docId, bytes, records }` to the session manager. Genesis ranges are emitted without records.

#### 8. `src/core/live/session.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:** A state machine per `PeerConn` implementing §4: `hello`/`prove` (rejects all other messages before both proofs pass), `member-heads`/`member-entries`, `secret-request`/`secret-bundle`, `have`/`diff`, `live`, `presence`/`cursor`, `blob-*` (live-only), `bye`, and `part` reassembly with 16 KB framing. It re-checks the peer's membership on every member-state change and closes with `bye { reason: 'not-member' }` when the peer is removed. Backpressure follows §4.

#### 9. `src/core/live/session-manager.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:**
    *   Starts and stops transports for the current room (from `members/crypto.ts`), plus the old room for 30 days after a rotation, in handover-only mode.
    *   Applies the connection policy (§5): `maxLivePeers`, one session per device, LAN preferred.
    *   Fans out `live` from the flusher.
    *   Exposes `peers$: Array<{ deviceId; state: 'direct' | 'lan' | 'via-backup' | 'offline' | { failed: string }; activeDocId? }>`.
    *   Follows the app lifecycle: `onAppBackground` closes everything on mobile, `onAppForeground` restarts.

#### 10. `src/core/members/crypto.ts` (Modify, from R2)

*   **Type / Scope:** Core module.
*   **Proposed Changes:**
    *   `deriveLive(epoch) → { roomId, signalPassword, doorbellKey, doorbellTag }`, next to R2's `dataKey`.
    *   Live-only delivery: `buildSecretBundle(epoch, recipients)` and `openSecretBundle(bundle)`, which carry the R2 key ring over sessions instead of `keys/secret/`. Epoch creation and folding stay R2's (`createEpoch`, `members/log.ts`); no member-log change.

#### 11. `src/core/members/service.ts` (Modify, from R2)

*   **Type / Scope:** Core module.
*   **Proposed Changes:**
    *   `removeMember`: in live-only vaults, gossip R2's `remove` and `secret-epoch` entries and send the new `secret-bundle` to connected members. Bucket vaults need no change, because R2 already rotates.
    *   Live-only invites (§9): `createLiveInvite`, which signs the invite record (with `tokenPublicKey`), seals `inviteRoomKey` to each owner device, stores it in `LocalStore('meta', 'liveInvites')`, and gossips it to owner peers through `invite-record { entry }` (sent only to sessions whose peer is an owner). Owner devices join the invite room for every unexpired record they hold, and drop the record once an `add` with that `inviteId` is folded;
    *   `joinLiveInvite(qr)`, which pins `genesisHash`, joins the invite room, and sends `hello { mode: 'invite' }` with the Ed25519 proof;
    *   owner-side approval in a session, followed by `add`, `member-entries`, and a sealed `secret-bundle`.

#### 12. `src/core/live/dependency-rule.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:** `acceptRemovedRecords(fork, removedRecords, memberRecords, memberState) → Set<recordHash>`: the rule from §6, using `frontiersToVV` on the verification fork. `dependedRemovedRanges(doc, ownParts, memberState, bucketCoverage)` for the uploader: R's ranges that this device's parts depend on and that R's batches up to `effectiveCutoff[R]` do not contain. `heldOnlyCount()` for diagnostics.

#### 13. `src/core/live/presence.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:** Sends `presence` (15 s and on change) and `cursor` (100 ms throttle, fetched docs only, encoded Loro cursors). Receives and resolves cursors with `getCursorPos`, and calls `EditorPort.renderRemoteCursors`. `presence$` for the peer list. Respects `sharePresence` and `showCursors`.

#### 14. `src/core/live/transfer.ts` (Create) *(restore)*

*   **Type / Scope:** Core module (live-only vaults).
*   **Proposed Changes:** Rebuilt from `archive/live-layer/file-transfer.service.ts`, `chunk-engine.service.ts`, and `asset-prober.service.ts` over the session's `blob-*` messages:
    *   probe who has a `blobHash`;
    *   64 KB chunks;
    *   resume by chunk index;
    *   sha256 check against `blobHash` before writing through `DiskPort`;
    *   mobile limits (one at a time, skip files over 50 MB with a notice);
    *   `transfers$` for the Sync tab.

#### 15. `src/core/sync/envelope.ts`, `uploader.ts`, `verifier.ts` (Modify)

*   **Type / Scope:** Core modules.
*   **Proposed Changes:**
    *   `envelope.ts`: `FORMAT_VERSION = 2`, `MIN_READER_VERSION = 1`, header `records?`, `rescueOf?` (per part), kind `sig-sidecar` (`encryption: 'data-key'`), key builder `sigSidecarKey(vaultId, docId, snapshotHash)`.
    *   `uploader.ts`: put `records` for every non-genesis range in `parts` (from the `RecordStore`). `buildRescueBatch({ rescueOf, ranges, records })`, which goes through the normal create-only path under the device's own prefix. Before packing a normal batch, attach parts from `dependedRemovedRanges` (marked `rescueOf`).
    *   `verifier.ts`: when `records` is present, apply `verifyDiffBeforeImport` checks per part. For `rescueOf`, check the outer signer is an active member and verify records against the author (accepting a removed author only through `acceptRemovedRecords`). Quarantine reasons gain `uncovered-range` and `ops-mismatch`.

#### 16. `src/core/sync/compactor.ts` and `src/core/sync/content-fetcher.ts` (Modify)

*   **Type / Scope:** Core modules.
*   **Proposed Changes:**
    *   `compactor.ts` (owner devices only, R2 D21): after each snapshot, write `snapshots/sigs/<docId>/<hash>` (create-only, `encryption: 'data-key'`) with every record covering ranges in the snapshot, and add `sigSidecar` to the manifest entry.
    *   `content-fetcher.ts`: load the sidecar into the `RecordStore` when fetching from an owner snapshot.

#### 17. `src/core/sync-core.ts` and `src/core/index.ts` (Modify)

*   **Type / Scope:** Core composition root.
*   **Proposed Changes:**
    *   Wire the flusher, records, session manager, live key derivation, dependency rule, presence, and transfer.
    *   `vaultMode` decides the wiring. `'live-only'` has no `ObjectStore`, so the poller, uploader, compactor, and cleanup are not created, and `keepFullCopy` is forced on.
    *   New API: `createLiveOnlyVault()`, `createLiveInvite()`, `joinLiveInvite(qr)`, `peers$`, `presence$`, `transfers$`, `setLiveEnabled(bool)`.

#### 18. `src/adapters/network/nostr-transport.ts` (Create) *(restore)*

*   **Type / Scope:** Adapter.
*   **Proposed Changes:** Rewritten from `archive/live-layer/trystero-adapter.ts`. `PeerTransport` over `joinRoom({ appId: 'op2p', password, relayUrls, rtcConfig: { iceServers } }, roomId)` from `trystero/nostr`. One raw-bytes action per peer mapped to `PeerConn` (`kind: 'direct'`). Maps relay and ICE failures to `onError` reasons.

#### 19. `src/adapters/network/lan/*` (Restore + Modify) and `src/adapters/network/lan-transport.ts` (Create)

*   **Type / Scope:** Adapters.
*   **Proposed Changes:**
    *   Restore `local-server.service.ts`, `lan-discovery.service.ts`, and `local-network-host-election.service.ts` from `archive/live-layer/` into `src/adapters/network/lan/`.
    *   Remove all `secretKey`, `sync-orchestrator`, and `network-manager` dependencies. Announce `roomId` only.
    *   `lan-transport.ts` implements `PeerTransport` (`kind: 'lan'`), with desktop as host and mobile as client.
    *   Move the archived tests for these modules back to `tests/adapters/lan/` and rewrite them to the new interfaces.

#### 20. `src/adapters/obsidian/cursor-extension.ts` (Create) *(restore)* and `src/adapters/obsidian/obsidian-vault-watcher.ts` (Modify)

*   **Type / Scope:** Adapters.
*   **Proposed Changes:**
    *   `cursor-extension.ts`: rebuilt from `archive/live-layer/cursor-extension.ts` as a CodeMirror 6 `StateField` + `ViewPlugin` showing remote carets and selections, with name labels fading after 3 s idle. Registered in `main.ts` through `registerEditorExtension`.
    *   `obsidian-vault-watcher.ts`: implement `onSelectionChange` (from the active `MarkdownView`'s editor) and `renderRemoteCursors` (dispatching an effect to the extension).

#### 21. `src/adapters/storage/indexed-db.provider.ts` (Modify)

*   **Type / Scope:** Adapter.
*   **Proposed Changes:** DB version 2 adds the `'sigs'` object store (upgrade handler, no data migration).

#### 22. `src/settings-types.ts`, `src/settings.ts` (Modify)

*   **Type / Scope:** Settings.
*   **Proposed Changes:**
    *   `settingsVersion: 2` with the §12 fields. The migration from R2's schema (version 1) sets `vaultMode: 'bucket'`.
    *   New **Live** section: live and LAN toggles, Nostr relays, ICE servers, `maxLivePeers`, presence and cursor toggles.
    *   New **Doorbell** subsection (M9).
    *   The first-run screen offers `"Create vault in a bucket"` (R1/R2) or `"Create live-only vault"` (§9), with the no-backup warning.

#### 23. `src/ui/link-modals.ts` (Modify), `src/ui/components/sync/PeerList.svelte` (Create), `src/ui/components/views/SyncView.svelte` and `src/adapters/obsidian/status-bar.ts` (Modify)

*   **Type / Scope:** UI.
*   **Proposed Changes:**
    *   `link-modals.ts`: the QR `v: 2` `live-invite`, and a scanner that detects `type: 'live-invite'` and runs `joinLiveInvite`, with a waiting screen (`"Keep this open until the owner approves"`).
    *   `PeerList.svelte`: §11 states with reasons and active notes.
    *   `SyncView.svelte`: adds the peer list, transfers (live-only), and the live-only banner.
    *   `status-bar.ts`: `"Live · N"` / `"Backup only"` / `"Live-only · N online"`.

#### 24. `archive/live-layer/README.md` (Modify)

*   **Type / Scope:** Documentation.
*   **Proposed Changes:** List which archived files R3 rebuilt, and where. The archived originals stay as historical reference. MQTT files stay archived permanently.

#### 25. Tests for M8 (Create)

*   **Type / Scope:** Unit and simulation tests.
*   **Proposed Changes:**
    *   `tests/core/canonical.test.ts`: corpus round trip; the same range gives identical bytes after different import orders; unknown `canon` throws.
    *   `tests/core/records.test.ts`: sign/verify; a tampered op gives `ops-mismatch`; a range not fully covered gives `uncovered-range`; a bridge peer with a valid `k` is accepted; another member's peer gives `foreign-peer`; `exportRecordedSpans` skips ranges without records.
    *   `tests/core/session.test.ts`: messages before `prove` are rejected; a non-member gets `bye not-member`; a wrong epoch gets `secret-request`; gossip spreads a `remove` and closes the removed peer's session; `part` reassembly.
    *   `tests/core/members-crypto-live.test.ts`: live derivations are stable and distinct from R2's `dataKey`; a device on the old epoch derives a different room; a secret bundle opens only for its recipient and yields the full key ring. (Epoch folding and rotation are tested in R2.)
    *   `tests/core/dependency-rule.test.ts`: a removed device's record that a member's accepted record depends on is accepted, on both layers; a held-but-unused one is rejected elsewhere; after the holder edits the note again, it is accepted; the uploader attaches depended ranges as `rescueOf` parts.
    *   `tests/core/transfer.test.ts`: chunked transfer with resume; hash mismatch rejected; mobile size cap.
    *   `tests/sim/live.test.ts`: the brief's M8 exit test on `InMemoryNetwork`. Two devices get each other's edits through `live` within the simulated 5 s. A partition falls back to the bucket. A forged record or foreign peer is never applied on either layer. Remove-while-live: a member that built on the removed device's edit converges with every other device, and no device stays stuck on pending ops. A member that only held it is the one allowed exception, until it edits that note again (D27).
    *   `tests/sim/live-only.test.ts`: create a live-only vault, invite and approve in session, full catch-up including attachments, removal rotates the epoch and the removed device cannot reconnect.

### M9: Doorbell, write budget, orphan rescue, request counters

#### 26. `src/adapters/network/nostr-client.ts` (Create)

*   **Type / Scope:** Adapter.
*   **Proposed Changes:** `DoorbellPort` using `nostr-tools` (`generateSecretKey` per session, `finalizeEvent`, `SimplePool`). `publish` sends kind `25050` with the `t` tag to the configured relays. `subscribe` uses the filter from §10. Reconnects on resume.

#### 27. `src/core/testing/in-memory-doorbell.ts` (Create)

*   **Type / Scope:** Test double.
*   **Proposed Changes:** A shared bus with drop and delay hooks.

#### 28. `src/core/live/doorbell.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:**
    *   `ring(kind, key?, seq?)`: build `Ring`, sign with the device key, encrypt with `doorbellKey`, publish.
    *   `heartbeat()` every 5 minutes in the foreground, carrying today's `{ b, c }` counts.
    *   On receive: decrypt, check `sig` and membership, ignore own rings. For `batch`, `manifest`, or `member`, call `poller.fetchKey(key)`.
    *   Track heartbeat times so the session manager can mark devices as `via-backup`.
    *   Respect the `doorbell` flag.

#### 29. `src/core/sync/write-budget.ts` (Create) and `src/core/sync/uploader.ts` (Modify)

*   **Type / Scope:** Core modules.
*   **Proposed Changes:**
    *   `write-budget.ts`: `shortDelayAllowed({ doorbellOn, viaBackupPeers, shortWritesToday, devicesSeenToday, budget }) → boolean`, the formula from §10. The daily counter lives in `LocalStore('meta', 'shortWrites')` and resets at UTC midnight.
    *   `uploader.ts`: pick 2 s / 10 s or 10 s / 60 s per flush window from `shortDelayAllowed`, and call `doorbell.ring('batch', key, seq)` after each successful `PUT` (also for manifests, member entries, and grants, from their writers).

#### 30. `src/core/sync/poller.ts` (Modify)

*   **Type / Scope:** Core module.
*   **Proposed Changes:** `fetchKey(key)` downloads one object, verifies and imports it as in a poll, records it in `LocalStore('meta', 'fetchedAhead')`, and skips those keys when the next list returns them (the cursor still advances).

#### 31. `src/core/live/rescue.ts` (Create)

*   **Type / Scope:** Core module.
*   **Proposed Changes:**
    *   Maintains `LocalStore('meta', 'unconfirmed')` from records received live from other devices.
    *   Crosses entries off when batches from their author list the record hashes.
    *   A timer every minute picks entries older than `rescueDelayMinutes` plus a per-entry random 0–5 minutes, relists the author's prefix, and if they are still missing calls `uploader.buildRescueBatch`.
    *   Off in live-only vaults and when the bucket is unreachable.

#### 32. `src/core/sync/request-counter.ts` (Create) and `src/core/sync/diagnostics.ts` (Modify)

*   **Type / Scope:** Core modules.
*   **Proposed Changes:**
    *   `request-counter.ts`: an `ObjectStore` decorator counting A, B, and C per UTC day into `LocalStore('meta', 'usage')`.
    *   `diagnostics.ts`: `BackupStatus` gains `usageToday` (own plus the account estimate from heartbeats), `shortWritesToday`, and `peers` (state counts). `"Export diagnostics"` adds usage, peer states with failure reasons, rescue counts, held-only counts for removed devices, and record counts.

#### 33. `src/ui/components/sync/Usage.svelte` (Create) and `src/settings.ts` (Modify)

*   **Type / Scope:** UI.
*   **Proposed Changes:**
    *   `Usage.svelte`: today's requests per class against the caps, with a warning style at ≥ 80%.
    *   Settings: the Doorbell subsection with the `doorbell` toggle, `doorbellDownloadBudget`, `rescueDelayMinutes`, and the class caps.

#### 34. Tests for M9 (Create)

*   **Type / Scope:** Unit and simulation tests.
*   **Proposed Changes:**
    *   `tests/core/doorbell.test.ts`: round trip; wrong key cannot decrypt; non-member ring ignored; own ring ignored; heartbeat marks `via-backup`; flag off sends nothing.
    *   `tests/core/write-budget.test.ts`: the formula at D = 2, 3, 4; budget exhausted falls back; UTC reset.
    *   `tests/core/rescue.test.ts`: confirmed entries are crossed off; an unconfirmed entry past the delay triggers a relist then a rescue; the author's later batch is a harmless duplicate; a removed author's records above the cutoff are never rescued by the timer.
    *   `tests/core/request-counter.test.ts`: classes counted correctly; daily reset.
    *   `tests/sim/doorbell-rescue.test.ts`: the brief's M9 exit test. With `InMemoryNetwork` partitioned, two devices see each other's edits through doorbell and bucket within the simulated 2–5 s while the budget lasts. Killing the author right after a live send gets the edit to the bucket through rescue, credited to the author, and every device converges.

### Documentation

| File | Action | Rationale |
|---|---|---|
| `docs/designs/serverless-sync-r3.md` | Create | This design. |
| `docs/designs/serverless-sync-r3-spike.md` | Create | Spike results (item 1). |
| `docs/designs/serverless-sync-r2.md` | Modify | Add a line under Scope linking to R3. Note that the vault secret lives in R2 (D16) and R3 only derives keys from it. |
| `docs/designs/serverless-sync-design.md` | Modify | Add an R3 link under the status banner. |
| `docs/designs/SITEMAP.md` | Modify if present | Register R3. |
| `README.md` | Modify | Live sync, LAN, live-only vaults (and their no-backup limit), doorbell (with privacy note and how to turn it off), TURN via `iceServersJSON`, presence and cursors, request usage. |
| `src/core/README.md` | Modify | Add `live/` to the subdirectory contract. |
| `src/core/live/README.md` | Create | Contract: signed records on every path, verify before import, no `obsidian` imports, transports are byte pipes. |
| `src/adapters/network/README.md` | Create | Nostr transport, LAN transport, Nostr doorbell client. |
| `archive/live-layer/README.md` | Modify | Item 24. |
| `CHANGELOG.md` | Modify | 0.4.0: live sync, live-only vaults, doorbell, rescue, presence and cursors. |
| `manifest.json`, `versions.json`, `package.json` | Modify | Version `0.4.0`. |

### Verification Plan

*   **Compilation/Build:** `npm run build`.
*   **Static Analysis & Linting:** `npm run lint`. The `src/core/**` import ban covers `src/core/live/**`. No `trystero`, `nostr-tools`, or `@codemirror/*` imports in core.
*   **Unit Tests:** `npm test`, all new `tests/core/**` and `tests/adapters/**` files.
*   **Simulation / Property Tests:** `tests/sim/live`, `live-only`, `doorbell-rescue`, with at least 200 `fast-check` runs per property and a fixed seed list. R1 and R2 simulation suites must still pass (G1–G19).
*   **Canonical corpus:** `tests/core/canonical.test.ts` runs in CI on every `loro-crdt` version bump.
*   **Node smoke test:** `npm run test:smoke`, extended so two `SyncCore`s connect over `InMemoryNetwork`, exchange a live edit, and verify records.
*   **Test Coverage Requirement:** ≥ 85% line coverage for `src/core/**` (excluding `src/core/testing/**`).
*   **Manual E2E (R3 exit):**
    1.  CUJ 14: desktop on home Wi-Fi and laptop on another network co-edit, with edits and cursors visible in < 5 s and `"Direct"` in the peer list.
    2.  CUJ 15: desktop and iPhone on one Wi-Fi with the router's internet unplugged sync through LAN.
    3.  CUJ 16: two phones on mobile data (no direct route) with `doorbell` on see edits in about 2–5 s. With it off, about 60–130 s.
    4.  CUJ 17: kill the phone right after a live send. The rescue batch appears in the bucket after 15–20 minutes, and History credits the phone.
    5.  CUJ 18: two laptops create and join a live-only vault on a LAN with no cloud account, including a 20 MB attachment.
    6.  CUJ 19: remove a collaborator during a live session. Their session closes, they cannot rejoin the room, and the remaining devices move to the new epoch without action.
    7.  Usage panel matches the B2 console's daily report within 10%.
    8.  `"Export diagnostics"` on the phone shows peer states, failure reasons, and record counts, with no note text or file names.

--------------------------------------------------------------------------------

*Drafted with EGM*
