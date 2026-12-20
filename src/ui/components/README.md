# `src/ui/components/` — Svelte UI Components

## Components
- `SidebarTabs.svelte` — Top navigation tabs switching between **Sync** and **History**.
- `SidebarContent.svelte` — Hosts the active sidebar view (`SyncView` or `HistoryView`).
- `ObsidianIcon.svelte` — Renders Lucide/Obsidian icons via `setIcon`.
- `sync/BackupStatus.svelte` — Displays pending changes, last backup time, last poll time, read-only banner, and last error from `syncStatus`.
- `sync/DownloadQueue.svelte` — Displays background download progress from `downloadQueue`.
- `views/` — Full tab and diff views (`SyncView`, `HistoryView`, `HistoryViewAvatar`, `HistoryViewTwoLine`, `DiffView`).
