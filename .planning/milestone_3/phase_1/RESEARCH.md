# Research: Milestone 3, Phase 1 — Architectural Refactor

## Objective
Audit the current `VaultSyncService` and related components to define the exact surface area for the `IFileSystem`, `ISyncableDocument`, and `IVaultWatcher` interfaces.

## 1. Obsidian API Surface Area
The following calls in `VaultSyncService` must be abstracted into `IFileSystem`:

| Current Call | Requirement |
| :--- | :--- |
| `this.app.vault.getAbstractFileByPath(path)` | Check existence and return basic `stat` |
| `file.stat.mtime` / `file.stat.size` | Metadata for change detection |
| `this.app.vault.read(file)` | Read UTF-8 text (Markdown) |
| `this.app.vault.readBinary(file)` | Read binary data (Images/PDFs) |
| `this.app.vault.modify(file, content)` | Update existing file content |
| `this.app.vault.create(path, content)` | Create new file with content |
| `this.app.vault.createFolder(path)` | Create new directory |
| `this.app.vault.trash(file, system)` | Safely delete/trash file |
| `this.app.vault.getAllLoadedFiles()` | Recursive scan for initial indexing |
| `(this.app.vault as any).getConfig('trashOption')` | Configuration for delete policy |

## 2. CRDT Logic Surface Area
The following Loro operations must be abstracted into `ISyncableDocument`:

- **Tree Management**: `roots()`, `createNode()`, `move()`, `delete()`, `isDeleted()`.
- **Metadata Registry**: `vaultRegistry.get(nodeId)`, `vaultRegistry.set(nodeId, meta)`, `vaultRegistry.delete(nodeId)`.
- **Text Synchronization**: `noteBlob.getDoc(nodeId)`, `doc.getText('text')`, `text.update(content)`, `text.toString()`.
- **Atomic Operations**: `doc.transact()`, `doc.commit()`.

## 3. State Requirements
The `ReconciliationState` must consolidate:
- `localFileCache`: `Map<string, { mtime, size, hash }>` (Disk change detection).
- `index`: `NodeID <-> Path` bidirectional mapping (CRDT/Disk bridge).
- `InError`: `Set<NodeID>` for tracking nodes that failed I/O.

## 4. Initialization Sequence
Currently, services are instantiated in `P2PBootstrapper.boot()`.
- **Refactor Requirement**: The `Bootstrapper` must instantiate `ObsidianFileSystem`, `LoroSyncableDocument`, and `ObsidianVaultWatcher` first, then inject them into the `VaultReconciler`.

## 5. Risk Assessment
- **Echo Loops**: The current `isRemoteUpdate` flag is shared across all files. If two remote updates happen simultaneously with a local edit, the state could get messy. 
- **Mitigation**: Move to a per-path "Ignore Set" in `IVaultWatcher`.
