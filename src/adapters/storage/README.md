# Storage Adapters (`src/adapters/storage/`)

## Overview

Concrete `ObjectStore` and `LocalStore` adapters implementing the ports in `src/core/ports.ts` for S3-compatible object buckets and per-vault browser IndexedDB storage.

## Modules

### `s3-object-store.ts` — `S3ObjectStore` (`implements ObjectStore`)
Built on `@aws-sdk/client-s3` with `forcePathStyle: true`, checksums set to `'WHEN_REQUIRED'`, and `ObsidianHttpHandler` (Obsidian `requestUrl`, avoiding browser CORS issues). Never writes `.probe` objects.

- **Constructor-injected credentials (`S3ObjectStoreConfig`):** Requires `{ endpoint, region?, bucket, accessKeyId, secretAccessKey, requestHandler? }` (defaulting `region` to `'us-east-1'`). Credentials are loaded by the shell from per-device `LocalSecureStore` — never read from `settings` or `data.json` — enabling transient instances for `Check bucket` and clean credential replacement.
- **Object operations:**
  - `put(key, body, { ifNoneMatch? })`: Sets `IfNoneMatch: '*'` when `ifNoneMatch` is true; maps `412` / `PreconditionFailed` to `'exists'`.
  - `get(key)`: Returns `Uint8Array | null` (`404` / `NoSuchKey` / `NotFound` → `null`).
  - `list(prefix, { startAfter?, delimiter?, max? })`: Maps `Contents` into `ObjectEntry[]` (`{ key, size, lastModified }` in epoch ms) alongside `prefixes` (`CommonPrefixes`) and `truncated` (`IsTruncated`).
  - `head(key)`: Uses `HeadObjectCommand`; automatically latches a `ListObjectsV2(Prefix: key, MaxKeys: 1)` fallback (`useListForHead`) on Obsidian Android's `"Stream closed"` 404 HEAD quirk.
  - `delete(keys)`: Batches `DeleteObjectsCommand` (`Quiet: false`) in chunks of `1000`, returning `{ deleted, failed }` with S3 error codes (`AccessDenied` → `403`, etc.) mapped to numeric HTTP status codes on per-key or chunk failures. Empty arrays return immediately.
- **Bucket metadata & lifecycle parsing (`getBucketMetadata(prefix?)`):**
  - Queries `GetBucketVersioningCommand` (`'enabled' | 'suspended' | 'disabled' | 'unknown'`) and `GetBucketLifecycleConfigurationCommand` in parallel.
  - Filters lifecycle rules strictly to `Status === 'Enabled'` whose rule prefix (`Filter.Prefix`, `Filter.And.Prefix`, or legacy `Prefix`) is empty (bucket-wide) or matches `prefix.startsWith(rulePrefix)`. Disabled-only or non-matching rules yield `{ lifecycle: 'none', hiddenVersionDays: null }`.
  - Reports `hiddenVersionDays` as the minimum finite `NoncurrentVersionExpiration.NoncurrentDays` across applicable rules (or `null`), mapping `404` / `NoSuchLifecycleConfiguration` to `'none'` and other errors to `'unknown'`.
- **Errors & teardown:** Wraps AWS SDK failures in `ObjectStoreError(op, status, message)`; `destroy()` disposes the underlying `S3Client`.

### `indexed-db.provider.ts` — `IndexedDBLocalStore` (`implements LocalStore`)
Per-vault IndexedDB provider backed by database `p2p-sync-<vaultId>` (falling back to `'default'`) at schema version `1`.

- **Object stores:** Creates and manages all 5 `StoreName` stores: `notes`, `bases`, `outbox`, `meta`, and `logs`.
- **Lifecycle & CRUD:** Deduplicates concurrent opens in `ensureReady()` via `initPromise` (resetting to `null` on open error). Exposes `initialize()`, `get`, `put`, `delete`, `deleteMany`, `keys`, `entries`, `clear()`, and `destroy()`.

## Verification
- `npm test -- tests/adapters/s3-object-store.test.ts` and `npm test`.
