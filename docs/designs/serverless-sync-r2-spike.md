# Serverless Sync R2 — External Spikes

* **Design Doc:** [serverless-sync-r2.md](./serverless-sync-r2.md) (Open Questions, §4, §9, Detailed Implementation Plan Items 1–2)
* **Slice:** Slice 1 (M4 External Spikes)
* **Date:** 2026-12-31

---

## Spike 1: `loro-crdt` `decodeImportBlobMeta` Peer Introspection

* **Status:** Verified (PASS — no fallback needed)
* **Package version tested:** `loro-crdt@1.21.1` (`^1.21.1`)

### Question
Does `decodeImportBlobMeta` on `loro-crdt@^1.21.1` list the exact set of peers that authored operations in an update blob without importing it into a `LoroDoc`? (If not, §4 would require importing every part into a throwaway `LoroDoc` and reading `version()`.)

### TypeScript Signature (`loro_wasm.d.ts`)

```ts
export function decodeImportBlobMeta(
  blob: Uint8Array,
  check_checksum: boolean,
): ImportBlobMetadata;

interface ImportBlobMetadata {
  /**
   * Import blob includes all the ops from `partial_start_vv` to `partial_end_vv`.
   * Does not constitute a complete version vector: only contains counters
   * from peers included within the import blob.
   */
  partialStartVersionVector: VersionVector;
  partialEndVersionVector: VersionVector;
  startFrontiers: OpId[];
  startTimestamp: number;
  endTimestamp: number;
  mode: "outdated-snapshot" | "outdated-update" | "snapshot" | "shallow-snapshot" | "update";
  changeNum: number;
}
```

### Verified Node Output (`loro-crdt@1.21.1`)

Running `decodeImportBlobMeta(bytes, true)` across representative update and snapshot blobs produced:

1. **Single-peer genesis update (peer `111`, `"hello"`):**
   ```json
   {
     "mode": "update",
     "changeNum": 1,
     "startFrontiers": [],
     "partialStartVV": { "111": 0 },
     "partialEndVV": { "111": 5 },
     "startTimestamp": 0,
     "endTimestamp": 0
   }
   ```
2. **Incremental 2nd-peer update (peer `222` exported `from: d1.version()`, depending on peer `111`):**
   ```json
   {
     "mode": "update",
     "changeNum": 1,
     "startFrontiers": [{ "peer": "111", "counter": 4 }],
     "partialStartVV": { "222": 0 },
     "partialEndVV": { "222": 6 },
     "startTimestamp": 0,
     "endTimestamp": 0
   }
   ```
3. **Incremental 3rd-peer update (peer `333` exported `from: d2.version()`, depending on peers `111` and `222`):**
   ```json
   {
     "mode": "update",
     "changeNum": 1,
     "startFrontiers": [{ "peer": "222", "counter": 0 }],
     "partialStartVV": { "333": 0 },
     "partialEndVV": { "333": 1 }
   }
   ```
4. **Concurrent multi-peer update (peers `555` and `666`):**
   ```json
   {
     "mode": "update",
     "changeNum": 2,
     "startFrontiers": [],
     "partialStartVV": { "555": 0, "666": 0 },
     "partialEndVV": { "555": 1, "666": 1 }
   }
   ```
5. **64-bit peer ID (`(1n << 63n) + 1234567890123456789n = 10457939926978232597`):**
   ```json
   {
     "mode": "update",
     "changeNum": 1,
     "startFrontiers": [],
     "partialStartVV": { "10457939926978232597": 0 },
     "partialEndVV": { "10457939926978232597": 3 }
   }
   ```
6. **Snapshot (peers `111` and `222`):**
   ```json
   {
     "mode": "snapshot",
     "changeNum": 2,
     "startFrontiers": [],
     "partialStartVV": {},
     "partialEndVV": { "111": 5, "222": 8 }
   }
   ```
7. **Empty update:**
   ```json
   {
     "mode": "update",
     "changeNum": 0,
     "startFrontiers": [],
     "partialStartVV": {},
     "partialEndVV": {}
   }
   ```
8. **Corrupted bytes (`check_checksum = true`):**
   Throws `Decode error: Checksum mismatch. The data is corrupted.`

### Conclusion for §4 Peer Proofs
* **Confirmed:** `decodeImportBlobMeta(partBytes, true)` directly lists the exact peers that have operations in an update without importing it.
* `meta.partialEndVersionVector.toJSON()` returns a `Map<PeerID, number>` where each key is the exact decimal string of the u64 peer ID (preserving full 64-bit precision).
* Causal dependencies on other peers appear **only** in `meta.startFrontiers`, never in `partialStartVersionVector` or `partialEndVersionVector`.
* **No §4 fallback is needed.** For normal parts, `BatchVerifier` can inspect `meta.partialEndVersionVector.toJSON().keys()` directly. For candidate genesis parts (`part.docId !== VAULT_DOC_ID`), `meta.startFrontiers.length === 0` and `meta.partialEndVersionVector.toJSON().size === 1` pre-screen the part before performing the single-change throwaway `LoroDoc` content check required by §4 (`deps.length === 0`, `timestamp === 0`, `Object.keys(toJSON()) === ['text']`, `peer === genesisPeerFor(docId, text)`).

---

## Spike 2: Shared Bucket Credential on Real S3-Compatible Providers

* **Status:** Pending real-provider HITL verification
* **Safety Note:** Per the R2 global invariant, **nothing deletes bucket objects until M7 (Slice 10)**. Proceeding with Slice 2+ implementation under the default §9 assumptions below is safe; any provider-specific adjustment discovered during HITL verification will be applied before M7 enables cleanup.

### Default §9 / D14 Assumptions We Proceed With
1. **Hiding via S3 `DeleteObjects` without version-delete permission:** `ObjectStore.delete(keys)` issues standard S3 `DeleteObjects` (in chunks of 1,000 keys, without `VersionId`). On a versioned bucket, this creates a delete marker (hiding the current version) while preventing permanent deletion of historical versions.
2. **Metadata & lifecycle inspection:** `ObjectStore.getBucketMetadata(prefix)` calls `GetBucketVersioning` and `GetBucketLifecycleConfiguration`, computing `hiddenVersionDays` as the minimum `NoncurrentDays` among enabled `NoncurrentVersionExpiration` rules whose prefix matches `prefix` (or `null` if no enabled rule matches).
3. **Check-bucket warnings:** `checkBucket` reports pass only when versioning is enabled and `hiddenVersionDays >= 30`, warning on:
   * Versioning disabled → `"overwritten or hidden files cannot be restored"`
   * `hiddenVersionDays === null` → `"deleted files will never free space"`
   * `hiddenVersionDays < 30` → retention window too short (G17)

### Manual HITL Verification Checklist

#### 1. Backblaze B2 (Primary Target)
Create a versioned bucket with a lifecycle rule hiding/purging noncurrent versions after 30+ days, and an application key scoped to that bucket with capabilities `listFiles, readFiles, writeFiles, readBuckets` and **no** `deleteFiles`:
- [ ] **(a) Metadata reads:** Confirm `GetBucketVersioning` and `GetBucketLifecycleConfiguration` succeed via S3 API with `readBuckets` (and verify the returned XML/SDK structure maps cleanly to `NoncurrentVersionExpiration.NoncurrentDays`).
- [ ] **(b) Hide without purge:** Confirm S3 `DeleteObjects` (without `VersionId`) succeeds and creates a hidden/delete-marker version rather than returning `403 AccessDenied`.
- [ ] **(b2) Version-delete blocked:** Confirm S3 `DeleteObject` / `DeleteObjects` **with** a `VersionId` is rejected with `403 AccessDenied` when `deleteFiles` is absent.
- [ ] **(c) Lifecycle purge:** Confirm the bucket's lifecycle rule purges the hidden version after the configured `daysFromHidingToDeleting` / `NoncurrentDays` window.
- [ ] Record exact SDK response shapes and any error codes here; if `readBuckets` cannot read lifecycle rules or `DeleteObjects` requires `deleteFiles`, update §9 before Slice 10 (M7).

#### 2. Cloudflare R2
Test against an R2 bucket with a scoped R2 API token (Object Read & Write):
- [ ] Record `GetBucketVersioning` response (status/error code — R2 does not support S3 object versioning as of design time).
- [ ] Record `GetBucketLifecycleConfiguration` response and whether `NoncurrentVersionExpiration` is supported.
- [ ] Confirm `checkBucket` emits the expected `"overwritten or hidden files cannot be restored"` warning on R2.

#### 3. MinIO (Self-Hosted S3)
Test against a versioned MinIO bucket with an IAM policy granting `s3:ListBucket`, `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:GetBucketVersioning`, `s3:GetLifecycleConfiguration` and explicitly denying `s3:DeleteObjectVersion`:
- [ ] Confirm `GetBucketVersioning` returns `Status: "Enabled"`.
- [ ] Confirm `GetBucketLifecycleConfiguration` returns enabled `NoncurrentVersionExpiration` rules matching the vault prefix.
- [ ] Confirm `DeleteObjects` (without `VersionId`) creates a delete marker while `DeleteObject` with `VersionId` returns `403 AccessDenied`.
- [ ] Confirm ILM / lifecycle expiration purges noncurrent versions after `NoncurrentDays`.
