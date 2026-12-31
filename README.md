# Obsidian Plugin P2P

Serverless, end-to-end encrypted synchronization for [Obsidian](https://obsidian.md) using [Loro CRDTs](https://loro.dev) and an S3-compatible bucket you own — no hosted sync server, no conflict files, and asynchronous collaboration with cryptographic access control.

## Highlights

- **Conflict-free CRDT merges:** Every device merges text and folder changes locally with Loro. Same-path creates, concurrent edits, and delete-vs-edit never produce conflict files. Edits made on disk while Obsidian is closed (including by AI agents) merge cleanly against a stored base and are tagged `external edit`.
- **Encrypted S3-compatible bucket:** All vault payloads (`batch`, `snapshot`, `manifest`, `member`, `invite`, `gc-log`) and attachments (`blobs/`) are encrypted with XChaCha20-Poly1305 under rotatable vault-secret epoch keys. Works on Backblaze B2 (free-tier reference provider), AWS S3, MinIO, and other S3-compatible stores with one shared bucket credential and no provider key API.
- **Cryptographic membership & history:** A signed, hash-chained member log (outside the CRDT) lists every person (`owner` or `editor`) and device. Readers verify signer membership and Loro peer-ID proofs, quarantine invalid batches, and attribute History sessions to `displayName (deviceName)` (with `Initial content` for genesis). Revert creates a forward change that syncs to everyone.
- **On-demand content:** Newly linked devices download only the file tree first, showing read-only placeholders until files are opened (or enable **Keep full copy**; reclaim local space via **Free up space**).
- **Owner snapshots & weekly cleanup:** Only owner devices compact snapshots and reclaim covered update files past the grace period (default 180 days, 24-hour minimum floor).

## 1. Bucket Setup

1. Create a private bucket on your S3-compatible provider (e.g., [Backblaze B2](https://www.backblaze.com/cloud-storage), AWS S3, or MinIO).
2. **Enable Object Versioning** so hidden or overwritten files remain recoverable.
3. **Configure a ≥ 30-day lifecycle rule** (`NoncurrentVersionExpiration` / `daysFromHidingToDeleting` ≥ 30 days) matching the bucket or vault prefix. Shorter windows reduce tamper recovery time; omitting a lifecycle rule means deleted objects never free storage space.
4. **Create one shared application key** scoped strictly to that bucket with list, read, write, and bucket-metadata permissions, and **without version-delete permission**:
   - **Backblaze B2:** `listFiles`, `readFiles`, `writeFiles`, `readBuckets` — leave **`deleteFiles` unchecked**.
   - **AWS S3 / MinIO:** grant `s3:ListBucket`, `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:GetBucketVersioning`, `s3:GetLifecycleConfiguration` and explicitly deny `s3:DeleteObjectVersion`.
5. **Set provider spending caps:** Configure **Caps & Alerts** (Backblaze B2) or storage/billing caps on your provider so a leaked key or hostile removed member cannot run up unexpected storage or request charges.

## 2. Creating a Vault & Saving Your Recovery Key

1. Open **Settings → P2P Sync**, enter your S3 endpoint, region, bucket name, access key ID, secret access key, and display name.
2. Click **Check bucket** to verify permissions, Object Versioning, and the ≥ 30-day lifecycle rule.
3. Click **Create vault**. The plugin generates a `vaultId`, initializes vault-secret epoch 1, writes the genesis member-log entry with this device as owner, and pins `genesisHash` locally.
4. **Save the Recovery Key:** Shown once as a 14-group Base32 code (confirm group 14 to enable it, or skip). Store it offline in a password manager or printed backup.

> [!CAUTION]
> **Total-loss warning:** Because the bucket is encrypted and no plaintext mirror is written, **losing every member device without your recovery key makes the encrypted bucket permanently unreadable.** Whenever a vault has only one owner device and no recovery key, the Members section displays a persistent warning.

- **Secrets stay off `data.json`:** Bucket credentials (`accessKeyId`, `secretAccessKey`), your device signing key, and the cached key ring live only in per-device `app.saveLocalStorage` (`LocalSecureStore`), so copying the vault folder never copies secrets.
- **Recovering owner access:** On a fresh device, run the **Recover owner access** command, enter your 14-group recovery code, and scan a **Re-link code** from any active member (or enter the bucket address, a credential from your provider console, `vaultId`, and `genesisHash` from `vault.json`).

## 3. Inviting Collaborators & Linking Devices

### Invite a person (offline approval supported)
1. **Owner:** Open **Settings → P2P Sync → Members → Invite person** (or run the **Invite person** command), enter a display name and role (`owner` or `editor`), and share the single-use QR code (expires after 24 hours).
2. **Invitee:** Install the plugin in an empty vault folder, scan the QR, and wait. The invitee's device pins `genesisHash`, uploads a signed join request (with encrypted device name), and displays a key fingerprint (`XXXX-XXXX-XXXX`). Local edits made while waiting stay safely in the outbox.
3. **Approval:** The next time any owner device is online (even hours later), a prompt shows the invitee's name, role, device name, and fingerprint. Compare the fingerprint and click **Approve**. Within ~2 minutes the invitee receives its sealed key ring, downloads the file tree, and uploads any queued edits.

### Link another device of your own
Use **Add device for `<person>`** in **Members** (same QR flow). Owner devices approve their own new devices immediately; editors ask an owner to approve.

## 4. Removing a Member or Device & Re-link Codes

- **One-action removal:** In **Members**, click **Remove** next to a person or an individual device and confirm. The plugin records a sequence cutoff in the member log and rotates the vault secret to a new epoch sealed only to the remaining active devices (and the recovery key).
  - Removing one lost phone leaves that person's other devices syncing with no re-invite.
  - Remaining members take **no action**.
  - Removed devices halt sync (`You were removed from this vault`), cannot decrypt anything written under the new epoch, and have post-cutoff writes quarantined by every active member.
- **Re-link codes:** Any active member can open **Show re-link code** (Settings or command palette) to display a QR containing the vault ID, pinned `genesisHash`, bucket address, and current bucket credential. Use it to reconnect existing devices after credential replacement or during owner recovery.

## 5. Manual Credential Replacement

Only needed if a removed member or leaked key actively hides, overwrites, or spams files in the bucket:

1. In your provider console, create a new scoped bucket key (same permissions, no version-delete) and **delete the old key**.
2. On an owner device, open **Settings → P2P Sync**, enter the new Access Key ID and Secret Access Key, and click **Save credentials & reconnect**.
3. Share a **Re-link code** with active members. Devices still holding the old key halt on `403` and resume as soon as they scan the code.
4. If any update or member-log file was hidden or overwritten before the key was replaced, restore it from version history using [docs/help/restore-hidden-file.md](docs/help/restore-hidden-file.md), then click **Retry** or run **Sync now**.

## 6. Cleanup, Storage Usage & Diagnostics

- **Owner-only cleanup:** Runs weekly by default (`gcIntervalDays: 7`, tightening to daily at ≥ 75% of `storageQuotaGb: 10`), deleting only objects at least 24 hours old: covered updates past `gcGraceDays` (default 180 days), superseded snapshots/manifests, non-owner manifests, expired join requests (> 7 days), old key epochs (> 30 days), and post-cutoff/non-member junk. `members/log/`, `gc-log/`, `blobs/`, and `vault.json` are never deleted.
- **Sync tab:** Shows backup status, storage usage (warning at ≥ 75% quota), last owner snapshot age, held-back (quarantined) batches with **Retry**, and warnings for missing/overwritten files, ignored non-owner manifests, or text divergence.
- **Diagnostics:** Run **Export diagnostics** to write a redacted JSON log bundle (note text, file names, display/device names, and credentials stripped).

## Known Limits

- **~2-minute sync latency:** Changes arrive within ~2 minutes (≤ 130 s at the default 90 s poll interval) while devices are in the foreground. Live WebRTC/LAN sync and seconds-level updates are planned for R3.
- **Visible bucket metadata:** Anyone holding the shared bucket credential (or a leaked invite QR) sees object names (device IDs, doc IDs, content-hash blob names), sizes, timing, and plaintext envelope headers — never note text, file names, member/device names, or attachment contents.
- **No readable plaintext mirror:** Plain-markdown `mirror/` files are not written so bucket contents stay encrypted. Disaster recovery uses the plugin plus your recovery key.
- **Monotonic attachment & history growth:** `blobs/` and full per-note CRDT history inside snapshots are not deleted or trimmed in this release.
- **Already-synced data:** Removing a member blocks future epochs and rejects new writes, but cannot erase copies already synced to their device.
- **Unpublished R1 development vaults:** No automatic migration; create a fresh vault and copy notes into it.

## Development & Architecture

```bash
npm install
npm run build        # production bundle (esbuild + Svelte + Loro WASM)
npm run lint         # ESLint including src/core/** obsidian-import ban
npm test             # Jest unit & simulation suite
npm run test:smoke   # plain-Node SyncCore smoke test
```

- Design specification: [docs/designs/serverless-sync-r2.md](docs/designs/serverless-sync-r2.md)
- Module contracts: [src/core/README.md](src/core/README.md), [src/core/members/README.md](src/core/members/README.md)

## License

[GNU GPL-3.0-or-later](LICENSE)
