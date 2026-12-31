# Core Members Module (`src/core/members/`)

## Contract & Boundaries

`src/core/members/` implements vault membership, causal access control, bucket encryption, asynchronous invites, removal with epoch rotation, owner recovery, and history authorship behind a single `core.members` facade (`MemberService`, wired in `src/core/sync-core.ts`).

- **Zero `obsidian` imports** (and no `svelte`, `src/adapters/**`, `src/ui/**`, `src/settings*`, or `src/utils/logger.ts`), enforced by `.eslintrc.cjs` and `npm run test:smoke`.
- All I/O enters through ports in `src/core/ports.ts`: `ObjectStore`, `LocalStore`, `SecureStore`, `Clock`, `Random`, and `Logger`.
- **Three modules** split responsibilities cleanly: `log.ts`, `crypto.ts`, and `service.ts`.

## Modules

### `log.ts` — Member Log & Causal Fold

The member log lives **outside Loro CRDT documents** so write authority can never be mutated by non-owner CRDT writers.

- **Wire format:** Append-only, hash-chained `MemberEntry` records (`seq`, `parents`, 16-byte `nonce`, `op`: `genesis | add | remove | secret-epoch`) stored at `<vaultId>/members/log/<pad12(seq)>-<hash16>` as MessagePack payloads inside signed `kind: 'member'`, `encryption: 'data-key'` envelopes.
- **Trust anchor & rollback protection (`MemberLogStore`):** Pins the full 32-byte SHA-256 `genesisHash` in `LocalStore('meta', 'genesisHash')` and keeps every seen entry permanently in `LocalStore('meta', 'memberLog')`. Downloads are verified against the key's `seq` and `hash16` before acceptance, and missing `memberHeads` are surfaced as warnings.
- **Causal fold (`foldMemberState`):**
  1. Sorts entries deterministically by ascending `(seq, entryHash)`.
  2. Accepts only the single `genesis` entry matching `genesisHash`; every other entry is valid only if its signer is an active owner (or `recoveryPublicKey`) in the memoized state folded strictly from its transitive `parents`.
  3. Tracks `knownDevices` (every device ever added, used for historical batch verification and History attribution) separately from `activeDevices` and `owners`. A later `add` descending from a `remove` re-activates the device.
  4. `max`-merges `{ cutoff, removalEpoch }` across concurrent `remove` entries targeting the same device, and resolves concurrent `secret-epoch` ties by lowest `entryHash`.
  5. Exposes helpers `isKnown`, `isActive`, `roleOf`, `mainPeerTable`, and `needsNewEpoch` (`!setEqual(epoch.recipients, activeDevices)`).

### `crypto.ts` — Vault Keys, Sealing & XChaCha20-Poly1305 Encryption

Owns all per-device `SecureStore` key names (`SECURE_KEY_DEVICE = 'device-key'`, `SECURE_KEY_BUCKET_CREDENTIAL = 'bucket-credential'`, `SECURE_KEY_RING = 'key-ring'`) so secrets never enter `data.json`.

- **Vault key ring & epochs:** `KeyRing = { vaultId, secrets: Array<{ epoch, secret(32B) }> }` holds epochs `1..n` (MessagePack-encoded). `createEpoch` seals the full ring to each active device (and optional `recoveryPublicKey`) at `<vaultId>/keys/secret/<pad12(epoch)>/<deviceId|recovery>`. `fetchLatestKeyRing` finds and opens the highest epoch containing this recipient without caching it.
- **Symmetric AEAD (`XChaCha20-Poly1305`):**
  - `dataKey(vaultId, epoch, secret) = HKDF-SHA256(secret, salt = utf8(vaultId), info = "op2p-data" ‖ u32be(epoch), 32)`.
  - `sealPayload` / `openPayload`: `nonce(24) ‖ XChaCha20-Poly1305(dataKey, nonce, plaintext, aad = rawHeaderBytes)` using the exact wire header slice as AAD.
  - `sealBlob` / `openBlob`: `u32be(epoch) ‖ nonce(24) ‖ XChaCha20-Poly1305(dataKey, nonce, plaintext, aad = utf8(objectKey))`, verifying `sha256(plaintext)` against the blob key.
- **Recipient sealing (`seal` / `open`):** Converts Ed25519 keys to X25519 (`ed25519.utils.toMontgomery*`), derives a 32-byte key with `HKDF-SHA256(shared, salt = ephPub ‖ recipientX25519Pub, info = "op2p-seal-v1")`, and encrypts with XChaCha20-Poly1305 using `sealAad(vaultId, recipientId, purpose)`.
- **Deterministic peers & recovery codes:** `bridgePeer(publicKey, k)` (`1 <= k <= 4096`) binds disk-bridge forks to a device with no persisted `peerOwners` table. `createRecoveryKey` / `parseRecoveryCode` encode a 32-byte Ed25519 seed as 13 RFC 4648 Base32 groups plus a 14th 20-bit checksum group (`"op2p-recovery-v1"`).

### `service.ts` — Membership Lifecycle (`core.members`)

Coordinates `MemberLogStore` and `crypto.ts` behind `MemberService`:

- **Setup & state:** `createVault` (writes `vault.json`, epoch 1 rings, genesis log entry, pins `genesisHash`), `load`, `state`, `getKeyRing`, `refreshMemberLog`, `heads`, `missingHeads`, plus `members$` and `joinRequests$` observables.
- **Async invites & re-linking:** `createInvite`, `refreshJoinRequests`, `approve`, `reject`, `submitJoinRequest`, `checkGrantOnce`, `pendingJoinStatus`, `cancelPendingJoin`, `relinkCode`, and `v: 1` QR codecs (`encodeQrPayload` / `decodeQrPayload`).
- **Removal, rotation, recovery & authorship:** `removeMember` (fixes cutoffs, writes `remove` under epoch `n`, seals epoch `n + 1` to remaining active devices + recovery, appends `secret-epoch` under `n + 1`, sends heartbeat), `reepochIfNeeded`, `recoverOwner`, and `resolveAuthor` (main-peer lookup + progressive-wave bridge-peer derivation).

## Invariants

- Never cache a fetched `KeyRing` in `SecureStore` until `foldMemberState(..., genesisHash)` confirms the ring envelope's signer is an owner.
- Always write sealed `keys/secret/<n+1>/*` objects before appending `secret-epoch(n+1)`, and always encrypt `remove` under the prior epoch `n` so removed devices can read their removal notice.
- `members/log/*` entries are append-only locally and protected from GC deletion.
