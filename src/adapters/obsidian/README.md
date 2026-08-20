# Obsidian Adapters

## Overview
Adapters bridging the sync engine's abstract domain ports (`ISyncableDocument`, `IFileSystem`, `IVaultWatcher`) to the Obsidian `App`/`Vault` API and Loro CRDT document storage.

## Interface
- `[loro-syncable-document.ts:LoroSyncableDocument]` (`implements ISyncableDocument`): Wraps `LoroCore` and `DocRepository` to manage CRDT tree nodes, vault registry metadata, markdown text, and binary snapshots.
  - `peerId` (getter): Returns `core.peerIdStr`.
  - Lifecycle & transactions: `initialize()`, `transact(cb)`, `onRemoteChange(cb)`, `offRemoteChange(cb)`, `destroy()`.
  - Tree operations: `createNode(parentId?)`, `moveNode(nodeId, parentId?)`, `deleteNode(nodeId)`, `getRoots()`, `getChildren(nodeId)`, `getParent(nodeId)`.
  - Metadata & lookup: `getMetadata(nodeId)`, `setMetadata(nodeId, meta)`, `deleteMetadata(nodeId)`, `getAllRegistryNodeIds()`, `findNodeByFilename(filename, parentId?)`, `refreshMetadataHash(nodeId)`.
  - Content: `getText(nodeId)`, `setText(nodeId, content, message?)`, `getBinary(nodeId)`, `setBinary(nodeId, data)`, `hasBinary(hash)`.
- `[obsidian-filesystem.ts:ObsidianFileSystem]` (`implements IFileSystem`): Wraps `App.vault` for vault file/folder I/O and SHA-256 hashing.
  - Methods: `read(path)`, `readBinary(path)`, `write(path, content)`, `writeBinary(path, content)`, `delete(path)`, `rename(oldPath, newPath)`, `exists(path)`, `mkdir(path)`, `listRecursive(path)`, `stat(path)`, `hash(path)`.
- `[obsidian-vault-watcher.ts:ObsidianVaultWatcher]` (`implements IVaultWatcher`): Subscribes to Obsidian `App.vault` file events with one-shot echo suppression.
  - Methods: `onEvent(cb)`, `ignoreNext(path)`, `start()`, `stop()`, `destroy()`.

## Invariants
- `[loro-syncable-document.ts:LoroSyncableDocument.initialize]`: Requires `core.doc` to be defined (throws `Error` otherwise); filters out local Loro events (`event.by === 'local'`) and invokes `changeCallbacks` with `'root'` for non-local events.
- `[loro-syncable-document.ts:LoroSyncableDocument.moveNode]` / `[loro-syncable-document.ts:LoroSyncableDocument.deleteNode]`: Only mutate a node if it exists in `core.tree` and `!node.isDeleted()`.
- `[loro-syncable-document.ts:LoroSyncableDocument.setText]`: Only updates CRDT text, commits `noteDoc`, and bumps `mtime` when `text.toString() !== content`; never updates `meta.hash` on text changes.
- `[loro-syncable-document.ts:LoroSyncableDocument.refreshMetadataHash]`: Only updates registry `hash` for non-markdown files (`meta.type === 'file' && !isMarkdown(nodeId)`) when the computed hash differs from `meta.hash`; returns early for markdown files (defaulting to markdown if filename is absent).
- `[loro-syncable-document.ts:LoroSyncableDocument.getBinary]`: Returns an empty `Uint8Array(0)` when metadata, `meta.hash`, or the stored snapshot is missing.
- `[loro-syncable-document.ts:LoroSyncableDocument.getRoots]` / `[loro-syncable-document.ts:LoroSyncableDocument.getChildren]` / `[loro-syncable-document.ts:LoroSyncableDocument.getParent]`: Exclude deleted nodes (`!n.isDeleted()`); `getChildren` returns `[]` for missing/deleted nodes; `getParent` converts `'[NONE]'` to `undefined`.
- `[obsidian-filesystem.ts:ObsidianFileSystem.getFile]`: Throws `Error('Path is not a file: ...')` if `path` does not resolve to a `TFile` (enforced by `read`, `readBinary`, and `hash`).
- `[obsidian-filesystem.ts:ObsidianFileSystem.getFileOrFolder]`: Throws `Error('Path not found: ...')` for missing non-root paths; `listRecursive` maps `''` and `'/'` to vault root and returns `[]` if target is not a `TFolder`.
- `[obsidian-filesystem.ts:ObsidianFileSystem.stat]`: Returns `undefined` if `path` is not a `TFile`.
- `[obsidian-filesystem.ts:ObsidianFileSystem.delete]` / `[obsidian-filesystem.ts:ObsidianFileSystem.rename]` / `[obsidian-filesystem.ts:ObsidianFileSystem.mkdir]`: `delete` uses `(app.vault as any).config?.trashOption === 'system'` to choose system vs. local trash and is a no-op if missing; `rename` is a no-op if `oldPath` is missing; `mkdir` is a no-op if `path` already exists.
- `[obsidian-filesystem.ts:ObsidianFileSystem.hash]`: Computes lowercase hex-encoded SHA-256 via `crypto.subtle.digest`.
- `[obsidian-vault-watcher.ts:ObsidianVaultWatcher.onEvent]`: Retains at most one callback, overwriting any previously registered callback.
- `[obsidian-vault-watcher.ts:ObsidianVaultWatcher.shouldIgnore]` / `[obsidian-vault-watcher.ts:ObsidianVaultWatcher.handleRename]`: Enforces one-shot echo suppression by deleting the matched path from `ignoreSet` on first match; `handleRename` suppresses if either the new `file.path` or `oldPath` is in `ignoreSet`.

## Side Effects
- `[loro-syncable-document.ts:LoroSyncableDocument]`: Subscribes/unsubscribes on `core.doc`; mutates `core.tree` (`createNode`, `move`, `delete`) and `core.vaultRegistry` (`set`, `delete`); updates/commits note CRDT documents (`noteDoc.commit`); persists binary snapshots via `noteBlob.storeExternalSnapshot()` and emits `'note:binary-updated'` on `noteBlob.events`; commits `core.doc` in `transact()`; logs via `logger.info` / `logger.error`.
- `[obsidian-filesystem.ts:ObsidianFileSystem]`: Performs vault filesystem mutations via `app.vault.process()`, `create()`, `modifyBinary()`, `createBinary()`, `trash()`, `rename()`, and `createFolder()`.
- `[obsidian-vault-watcher.ts:ObsidianVaultWatcher]`: Registers and unregisters `'create'`, `'modify'`, `'delete'`, and `'rename'` listeners on `app.vault`, mutates internal `ignoreSet`, and invokes the registered `VaultEvent` callback.

## Verification
- Run: `npm test`
