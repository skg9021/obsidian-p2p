# `src/adapters/obsidian/` — Obsidian Platform Adapters

## Modules
- `local-secure-store.ts` — `LocalSecureStore` implementing `SecureStore` via `app.loadLocalStorage` / `app.saveLocalStorage` scoped under `p2p-device-key-<vaultId>` so Ed25519 device keys never live inside the vault folder or `data.json`.
- `obsidian-filesystem.ts` — `ObsidianFileSystem` implementing `DiskPort` over `app.vault.adapter`, preserving `app.vault.process` for open markdown files so active editors are not reset.
- `obsidian-vault-watcher.ts` — `ObsidianVaultWatcher` coalescing vault `create`/`modify`/`delete`/`rename` events into 300 ms debounced `DiskEvent[]` batches for `SyncCore.onDiskBatch`, and implementing `EditorPort` (`ignoreNext`, `isEditorOpen`).
- `status-bar.ts` — Renders `SyncCore.status$` and `SyncCore.queue$` in the Obsidian status bar (with overdue warning when pending uploads exceed 10 minutes online) and opens the Sync sidebar tab on click.
- `commands.ts` — Registers R1 Obsidian commands (`Check bucket`, `Export diagnostics`, `Sync now`, `Show link QR`, `Free up space for current file/folder`, `Fetch current file`) and the file-menu `Free up space` item.
- `open-hooks.ts` — Subscribes to `workspace.on('file-open')` to fetch placeholder notes and unfetched embedded attachments (`metadataCache.getFileCache`), and binds `document.visibilitychange` to `onAppBackground()` / `onAppForeground()`.
