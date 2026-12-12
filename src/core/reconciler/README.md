# Vault Reconciler

## Overview
Maintains bidirectional synchronization between the local filesystem and the CRDT vault document (`ISyncableDocument`), including path filtering, in-memory/persisted path-to-node mapping state, conflict deduplication, local filesystem event ingestion, and remote-to-disk reconciliation.

## Interface
- `[reconciliation-state.ts:ReconciliationState]` Class (`constructor(mappingStorage?: IMappingStorage)`) with methods: `initialize()`, `setMapping(nodeId, path)`, `deleteByPath(path)`, `deleteById(nodeId)`, `getPath(nodeId)`, `getIdByPath(path)`, `getAllPaths()`, `getAllMappedIds()`, `getCachedMetadata(path)`, `setCachedMetadata(path, meta, nodeId?)`, `getNodesByHash(hash)`, `getHash(nodeId)`, `trackHash(hash, nodeId)`, `untrackHash(hash, nodeId)`, `deleteCachedMetadata(path)`, `setError(nodeId)`, `clearError(nodeId)`, `isError(nodeId)`, `clear()`.
- `[vault-filter.ts:VaultFilter]` Class (`constructor(scopePrefix?: string)`) with methods: `isSyncable(path)`, `toLogicalPath(path)`, `toPhysicalPath(logicalPath)`.
- `[vault-reconciler.service.ts:VaultReconciler]` Class (`constructor(app, fs, doc, state, treeIndex, mappingStorage, filter, watcher)`) with public property `doc: ISyncableDocument`, getter `isStable`, and methods: `forceApply(nodeId)`, `onStabilityChange(cb)`, `bootstrap()`, `proactiveScan(getIDByPath, handleLocalFile)`, `reconcile(roots, registry, getPath, full)`, `getNodesByHash(hash)`, `updateCache(path, hash, mtime, nodeId?)`, `findConflicts(registry, getPath)`, `getPath(nodeId)`, `getOrCreateNode(path, isFolder)`, `handleLocalEvent(event)`, `applyToDisk(nodeId?)`, `auditDisk()`, `destroy()`.

## Invariants
- `[reconciliation-state.ts:setMapping]` Maintains bidirectional in-memory maps (`pathToId` and `idToPath`) and calls `trackHash` when `fileCache` already holds metadata for `path`.
- `[reconciliation-state.ts:deleteById]` Removes the mapping from in-memory `idToPath` and `pathToId` only without deleting from `mappingStorage` (unlike `deleteByPath`).
- `[reconciliation-state.ts:untrackHash]` Deletes `idToHash` for `nodeId` only when `idToHash.get(nodeId) === hash`.
- `[vault-filter.ts:constructor]` Non-empty `scopePrefix` is normalized to always end with `'/'`.
- `[vault-filter.ts:isSyncable]` Normalizes backslashes to `'/'`, rejects paths matching or containing ignored prefixes (`'.obsidian'`, `'.trash'`, `'.git'`, `'.DS_Store'`, `'desktop.ini'`), and rejects paths outside `scopePrefix` when set.
- `[vault-reconciler.service.ts:applyToDisk]` Sets `isStableInternal` to `false` on entry and always restores `true` in `finally`, flushing queued `stabilityCallbacks`.
- `[vault-reconciler.service.ts:onStabilityChange]` Invokes callback synchronously if `isStableInternal` is already `true`; otherwise queues it until stability is restored.
- `[vault-reconciler.service.ts:applyToDisk]` Shadow node guard skips writing a file when `metadata.hash` is truthy and `!== EMPTY_HASH` while CRDT text content is empty; calls `watcher.ignoreNext(actualPath)` before writing and skips writes when disk content already matches CRDT content.
- `[vault-reconciler.service.ts:handleLocalEvent]` Ignores events where `filter.isSyncable(event.path)` is `false`; treats `.md` (case-insensitive) as text and all other files as binary.
- `[vault-reconciler.service.ts:getOrCreateNode]` Resolves path segments top-down via `treeIndex` then `doc.findNodeByFilename(name, parentId)` before creating a new CRDT node.
- `[vault-reconciler.service.ts:resolveConflictPath]` Deduplicates path collisions when `shouldDeduplicate` returns `true` (always `true` for folders; equal metadata hashes or equal text content for files); otherwise breaks ties lexicographically by `nodeId` and appends `' (Conflict <nodeId[0..3]>)'` to the loser.
- `[vault-reconciler.service.ts:deduplicateNode]` Tie-break precedence for deduplication winner is: (1) node having `metadata.hash`, (2) higher `metadata.mtime`, (3) lexicographically smaller `nodeId`.
- `[vault-reconciler.service.ts:recursivelyCleanupMapping]` Targets `rootPath` and all descendant paths matching `path === rootPath || path.startsWith(rootPath + '/')` for metadata, `treeIndex`, cache, and mapping removal.
- `[vault-reconciler.service.ts:auditDisk]` Adopts unmapped disk files into CRDT content only when remote hash is missing, `null`, or `EMPTY_HASH`; for mapped files with changed `mtime`/`size` and differing hash, updates CRDT only when `localMtime >= remoteMtime || !currentMeta?.hash`.

## Side Effects
- `[reconciliation-state.ts:initialize]` Reads all persisted mappings from `mappingStorage.getAllMappings()` into memory.
- `[reconciliation-state.ts:setMapping]` Asynchronously persists mapping via `mappingStorage.putMapping(path, nodeId)` and logs errors via `logger.error`.
- `[reconciliation-state.ts:deleteByPath]` Asynchronously deletes persisted mapping via `mappingStorage.deleteMapping(path)`.
- `[vault-reconciler.service.ts:constructor]` Registers `handleLocalEvent` listener on `watcher.onEvent`.
- `[vault-reconciler.service.ts:bootstrap]` Runs `auditDisk()` and starts `watcher.start()`.
- `[vault-reconciler.service.ts:reconcile]` Mutates `state` hash registry via `state.trackHash(meta.hash, nodeId)`, queries `doc.hasBinary(meta.hash)`, and logs missing hash counts via `logger.info`.
- `[vault-reconciler.service.ts:handleLocalEvent]` Reads local files via `fs.read`/`fs.readBinary`, mutates CRDT document inside `doc.transact` (`createNode`, `setMetadata`, `setText`, `setBinary`, `moveNode`, `deleteNode`, `deleteMetadata`), and updates/clears `treeIndex`, `state`, and `mappingStorage`.
- `[vault-reconciler.service.ts:applyToDisk]` Mutates disk via `fs.write`, `fs.writeBinary`, `fs.mkdir`, and `fs.delete` (via `handleRemoteDelete`), suppresses watcher events via `watcher.ignoreNext`, updates `treeIndex`, may delete duplicate CRDT nodes via `deduplicateNode`, and invokes `stabilityCallbacks`.
- `[vault-reconciler.service.ts:handleRemoteDelete]` Displays an Obsidian `Notice` if the deleted path matches `app.workspace.getActiveFile().path`, deletes the path via `fs.delete` (ignoring `ENOENT`), cleans up mappings/metadata/cache, and sets or clears node error state in `ReconciliationState`.
- `[vault-reconciler.service.ts:auditDisk]` Recursively lists, stats, hashes, and reads disk files via `fs`, mutates CRDT nodes/content/metadata inside `doc.transact`, and updates `treeIndex` and `state` file cache.
- `[vault-reconciler.service.ts:forceApply]` Mutates `forceApplyNodes` set and logs via `logger.debug`.
- `[vault-reconciler.service.ts:destroy]` Calls `watcher.stop()`, clears `stabilityCallbacks`, and invokes `watcher.destroy()` if defined.

## Verification
- Run: `npm test`
