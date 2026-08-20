# Storage Adapters

## Overview
Local IndexedDB persistence and S3-compatible remote snapshot and content-addressed asset storage adapters, along with P2P-to-S3 fallback grace-period tracking.

## Interface
- `[indexed-db.provider.ts:IndexedDBStorageProvider]` (`implements IDocStorage, IMetadataStorage, IMappingStorage`): IndexedDB v4 storage adapter (default DB `'p2p-note-blobs'`) backing CRDT snapshots, note metadata, and path-to-node mappings.
  - Lifecycle: `initialize()`, `clear()`, `destroy()`.
  - Document snapshots (`IDocStorage`): `load(docId)`, `save(docId, data)`, `remove(docId)`, `loadSubdocs(_parentDocId)` (placeholder returning `[]`).
  - Note metadata (`IMetadataStorage`): `getNoteMeta(nodeId)`, `putNoteMeta(nodeId, meta)`, `getAllNoteMeta()`, `deleteNoteMeta(nodeId)`.
  - Path mappings (`IMappingStorage`): `getMapping(path)`, `putMapping(path, nodeId)`, `deleteMapping(path)`, `getAllMappings()`.
- `[s3-fallback.service.ts:S3FallbackManager]`: Tracks P2P asset discovery timestamps to gate fallback downloads from S3.
  - Methods: `shouldFallbackToS3(hash)`, `clear(hash)`.
- `[s3-sync.service.ts:S3SyncService]`: Manages S3 binary Loro snapshots, human-readable markdown snapshots, content-addressed binary assets, trash lifecycle, and orphan scrubbing.
  - Properties: `onSnapshotSuccess` (`(() => Promise<void>) | undefined`).
  - Lifecycle & snapshots: `initialize()`, `reconfigure()`, `performPeriodicSnapshot(force?)`, `getPeerId()`, `performHumanReadableSnapshot()`, `onAppClose()`, `testConnection()`, `destroy()`.
  - CAS assets & trash: `hashAsset(data)`, `uploadAsset(data, contentType)`, `downloadAsset(hash)`, `moveAssetToTrash(hash)`, `emptyTrash(hash)`, `scrubOrphanedAssets()`.

## Invariants
- `[indexed-db.provider.ts:IndexedDBStorageProvider.initialize]`: Idempotent via `initialized` flag and in-flight `initPromise` deduplication; opens IndexedDB at version `4` with object stores `'snapshots'`, `'metadata'`, and `'mappings'`; resets `initPromise` to `null` on error.
- `[indexed-db.provider.ts:IndexedDBStorageProvider.ensureReady]`: All CRUD operations require an initialized `IDBDatabase` (awaiting `initPromise` if in-flight) or throw `Error('Storage not initialized')`.
- `[s3-fallback.service.ts:S3FallbackManager.shouldFallbackToS3]`: Always returns `false` when `isS3Enabled` is `false`; returns `false` on first sighting of a hash and returns `true` only after elapsed time exceeds `GRACE_PERIOD` (`15000ms`).
- `[s3-sync.service.ts:S3SyncService.initialize]`: Requires `s3Endpoint`, `s3AccessKeyId`, `s3SecretAccessKey`, and `s3BucketName` (leaves `s3Client` null otherwise); derives `vaultId` as `'vault-' + securityService.hashString(settings.secretKey).slice(0, 16)` and configures `S3Client` with `forcePathStyle: true` and `ObsidianHttpHandler`.
- `[s3-sync.service.ts:S3SyncService.performPeriodicSnapshot]`: Uploads binary snapshot (`${vaultId}/state/latest.loro`) only when `force || leaderElectionService.getIsLeader()`, throws `Error('S3 client is not initialized.')` if `s3Client` is null, and skips upload when `!force && currentHash === lastUploadedHash`; runs human-readable snapshots whenever `settings.enableHumanReadableSnapshots` is `true` regardless of leadership.
- `[s3-sync.service.ts:S3SyncService.performHumanReadableSnapshot]`: Requires initialized `s3Client`, `vaultId`, and `peerId`; uploads only nodes with `meta.type === 'file'` and `.md` suffix whose content hash differs from Loro map `'s3-snapshot-hashes'`.
- `[s3-sync.service.ts:S3SyncService.getPeerId]`: Resolves peer ID in fallback order `loroService.peerId` -> `loroService.peerIdStr` -> `LoroIdentityManager.getOrCreatePeerId()` -> `'mock-peer-id'`.
- `[s3-sync.service.ts:S3SyncService.uploadAsset]`: Deduplicates CAS assets at `${vaultId}/assets/${hash}` by issuing `GetObjectCommand` first and uploading only when `error.name === 'NoSuchKey'`.
- `[s3-sync.service.ts:S3SyncService.moveAssetToTrash]` / `[s3-sync.service.ts:S3SyncService.emptyTrash]` / `[s3-sync.service.ts:S3SyncService.scrubOrphanedAssets]`: All no-op unless `leaderElectionService.getIsLeader() && s3Client !== null`; `scrubOrphanedAssets` treats an asset as referenced if listed in node `meta.hash` or matched by `/assets\/([a-f0-9]{64})/g` in `.md` file text.
- `[s3-sync.service.ts:S3SyncService.testConnection]`: Throws if `s3Client` is null or if `ListObjectsV2Command` fails.

## Side Effects
- `[indexed-db.provider.ts:IndexedDBStorageProvider]`: Opens/closes IndexedDB v4, creates `'snapshots'`, `'metadata'`, and `'mappings'` stores in `onupgradeneeded`, executes readonly/readwrite `get`, `put`, `delete`, `clear`, and `openCursor` transactions, and logs via `logger`.
- `[s3-fallback.service.ts:S3FallbackManager]`: Mutates internal `firstSeenAt` Map on first sighting and `clear()`, and logs fallback timeouts via `logger.info`.
- `[s3-sync.service.ts:S3SyncService]`: Sends S3 `GetObjectCommand`, `PutObjectCommand`, `CopyObjectCommand`, `DeleteObjectCommand`, and `ListObjectsV2Command` requests via `ObsidianHttpHandler`; imports downloaded Loro snapshots into `loroService.doc` and updates Loro map `'s3-snapshot-hashes'`; reads/writes/removes `localStorage` keys (`p2p-s3-last-hash-${vaultId}`, `p2p-s3-checkpoint-${vaultId}`, `p2p-pending-snapshot-${vaultId}`); manages `snapshotInterval` (`setInterval`/`clearInterval`); subscribes to `leaderElectionService.onLeaderChange`; invokes `onSnapshotSuccess()`; computes SHA-256 via `crypto.subtle.digest`.

## Verification
- Run: `npm test`
