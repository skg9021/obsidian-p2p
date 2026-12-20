# `src/adapters/storage/` — Storage Adapters

## Modules
- `s3-object-store.ts` — `S3ObjectStore` implementing `ObjectStore` over `@aws-sdk/client-s3` (`forcePathStyle: true`) and `ObsidianHttpHandler` (`requestUrl`). Supports create-only `PutObject` (`IfNoneMatch: '*'` → `'exists'` on 412), `GetObject` (`null` on 404), `ListObjectsV2` (`StartAfter`, `Delimiter`, `MaxKeys`), `HeadObject`, and `getBucketMetadata()` (`GetBucketVersioning` + `GetBucketLifecycleConfiguration`, returning `'unknown'` on failure). Maps failures to `ObjectStoreError`. Exposes no `delete` method and writes no `.probe` objects.
- `indexed-db.provider.ts` — `IndexedDBLocalStore` implementing `LocalStore` (`get`, `put`, `delete`, `deleteMany`, `keys`, `entries`) backed by IndexedDB database `p2p-sync-<vaultId>` (v1) with the 5 stores: `notes`, `bases`, `outbox`, `meta`, `logs`.
