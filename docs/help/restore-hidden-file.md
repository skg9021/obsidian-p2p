# Restoring a Hidden or Overwritten File Version

## When You See This Warning

The Sync tab links here when the plugin detects bucket tampering or an unexpected deletion:

- **`Update file <key> is missing from the bucket`** (`missing-update`): an update sequence number above the owner-compacted watermark disappeared.
- **`Update file <key> was overwritten`** (`overwritten-update`): a re-downloaded update failed its Ed25519 signature check.
- **`A member-log entry is missing from the bucket`** (`missing-member-log`): a batch referenced a `members/log/` entry that is no longer listed.

Because the plugin's shared bucket credential has no permission to permanently delete historical versions, **Object Versioning** keeps the previous valid copy as a hidden (noncurrent) version until your bucket's lifecycle rule purges it (at least 30 days when configured as recommended). Restore the file in your storage provider's console **before that lifecycle window expires**.

## 1. Note the Object Key

Copy the exact key shown in the Sync tab warning, for example:

- `<vaultId>/updates/<deviceId>/<seq>`
- `<vaultId>/members/log/<seq>-<hash16>`

You need console access with permission to view and manage object versions (the plugin's shared application key intentionally lacks version-delete access).

## 2. Restore in Backblaze B2

1. Sign in to the Backblaze B2 console and open **Buckets → Browse Files** for your vault bucket.
2. Navigate to the object's folder (`<vaultId>/updates/<deviceId>/` or `<vaultId>/members/log/`).
3. Locate the affected filename and open its version history (click the version count badge, e.g. `(2)`, or toggle **Show Hidden Files** to reveal `*` hide markers).
4. **If the file is missing (hidden):**
   - Find the newest entry marked with `*` (the hide marker).
   - Select **only the hide marker** and click **Delete**.
   - The previous valid version immediately becomes the active current version again.
5. **If the file was overwritten:**
   - Check the timestamps and sizes to identify the newer corrupted version versus the original signed version.
   - Delete the newer corrupted version so the earlier valid version becomes current again (do **not** delete the original version).

## 3. Restore in AWS S3, MinIO, or Other S3-Compatible Consoles

1. Open your bucket in the provider console and turn on **Show versions**.
2. Navigate to the exact object key from the warning.
3. **If the file is missing (Delete marker present):**
   - Select the latest **Delete marker** for that key and choose **Delete** (permanently removing only the delete marker restores the prior version).
4. **If the file was overwritten:**
   - Delete the newer bogus version (or copy the previous valid version back onto the same key) so the last valid version is current again.

> [!NOTE]
> Providers without S3 object versioning (such as Cloudflare R2) cannot recover hidden or overwritten objects from version history.

## 4. Verify Recovery in Obsidian

1. Return to Obsidian and open the **Sync** tab.
2. Click **Retry** (in **Held back** / **Warnings**) or run the **Sync now** command.
3. The plugin re-fetches the restored key, verifies its Ed25519 signature, imports any held-back updates, and clears the warning automatically.

## 5. Stop Ongoing Tampering (If Hostile)

If a removed member or leaked key is actively hiding or overwriting files:

1. Create a new scoped bucket key (list/read/write/bucket-metadata, **no** version-delete) in your provider console and **delete the old key immediately**.
2. On an owner device, open **Settings → P2P Sync**, enter the new key, and click **Save credentials & reconnect**.
3. Share a new **Re-link code** with active members so their devices resume after `403` (see [README.md](../../README.md#5-manual-credential-replacement)).
