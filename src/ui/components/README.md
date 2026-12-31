# UI Components (`src/ui/components/`)

## Overview

Svelte components powering the two-tab P2P Sync sidebar (**Sync** and **History**), sync health and quarantine widgets, author-attributed history trees, and the semantic diff/restore view.

## Layout & Chrome
- `SidebarTabs.svelte`: Two-tab navigation bar (`sync` with `activity` icon, `history` with `history` icon) dispatching `tabChange` (`"sync" | "history"`).
- `SidebarContent.svelte`: Mounts `SyncView` or `HistoryView` based on `activeTab` (defaulting to `SyncView`) and forwards `plugin`.
- `ObsidianIcon.svelte`: Thin `display: contents` wrapper rendering an Obsidian icon via `setIcon(container, iconId)`.

## Sync Widgets (`sync/`)
- `BackupStatus.svelte`: Reactively reads `$syncStatus` (`loroStore.ts`) and renders:
  - **Halted / error / read-only banners:** `syncHaltedReason` (`'removed'` → `"You were removed from this vault."`, `'auth-denied'` → credential/re-link prompt), `readOnlyReason`, and `lastError`.
  - **Status grid:** Pending change count, relative ages for last backup, last poll, and `lastOwnerSnapshotAt` (when present), plus storage usage formatted by `formatStorageUsage` (`status-bar.ts`) with warning styling when `isStorageWarning(storage)` is true (≥ 75% of quota or truncated bucket listing).
- `DownloadQueue.svelte`: Reads `$downloadQueue` and renders an active progress bar (`completed / total`) whenever downloads are running or queued.
- `Quarantine.svelte`: Reads `$quarantineEntries` and accepts `onRetry?: () => void | Promise<void>`. Renders a `"Held back"` panel only when entries exist, grouped by device (shortened device ID, change count, mapped reason labels for `unknown-device`, `removed`, `foreign-peer`, `bad-signature`, and `no-key`) with a single-flight **Retry** button.

## Sidebar & Diff Views (`views/`)
- `SyncView.svelte`: Composes `BackupStatus`, `DownloadQueue`, action buttons (**Sync now**, **Compact now**, **Check bucket** showing versioning/lifecycle notices and inline bucket warnings), conditional `Quarantine` (`onRetry` invokes `core.retryQuarantine()` with `pollNow()` fallback), and `$syncWarnings` (linking `missing-update`, `overwritten-update`, or custom `helpPath` warnings to `docs/help/restore-hidden-file.md`).
- `HistoryView.svelte`: Reads `$loroState` (`history`, `historyTitle`, `currentPath`, `currentDocId`), toggles between `HistoryViewAvatar` (default) and `HistoryViewTwoLine`, resolves before/after text via `HistoryService.textAt`, formats version labels with `displayName (deviceName)` and `(removed)` suffixes, and opens `HistoryDiffView`.
- `HistoryViewAvatar.svelte` & `HistoryViewTwoLine.svelte`: Recursive session/edit items resolving `HistoryAuthor` / `CollatedEditor[]`. Both color avatars/dots consistently by `personId ?? id` (`getColor`), render `"Initial content"` for genesis commits, display platform icons (`desktop` / `mobile`), and preserve `"removed"` and `"external edit"` badges.
- `DiffView.svelte`: Semantic diff renderer (`diff-match-patch`) with copy actions and a **Restore** button that writes a syncing forward change.

## Verification
- `npm run build` and `npm test`.
