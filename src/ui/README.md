# `src/ui/` — Obsidian Views, Stores, and Link Modals

## Purpose
Svelte 4 sidebar views, semantic diff/restore view, writable stores fed by `SyncCore` observables, and Link QR modals.

## Key Modules
- `loroStore.ts` — Svelte writable stores: `loroState` (collated history for active note or vault), `syncStatus` (`BackupStatus`), and `downloadQueue` (`DownloadQueueState`). Re-exports `HistoryItem` and `CollatedSession` from `src/core/history/history-types.ts`.
- `link-modals.ts` — `ShowLinkQrModal` (msgpack + base64url `{ v: 1, vaultId, s3* }` QR + copyable code with plaintext warning) and `ScanLinkQrModal` (camera + paste, validates `v === 1` and required fields, confirms before overwriting an existing `vaultId`).
- `design-tokens.css` & `nexus-sync-tokens.css` — Theme tokens merged into root `styles.css`.

## Subdirectories
- `views/` — Obsidian `ItemView` shells (`SidebarView.ts`, `HistoryDiffView.ts`).
- `components/` — Svelte components (`SidebarTabs`, `SidebarContent`, `ObsidianIcon`, `sync/`, `views/`).
- `utils/` — Svelte actions (`actions.ts`).
