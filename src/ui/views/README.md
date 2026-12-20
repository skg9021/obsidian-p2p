# `src/ui/views/` — Obsidian ItemView Shells

## Views
- `SidebarView.ts` — `P2PSidebarView` (`VIEW_TYPE_P2P_SIDEBAR`) mounting `SidebarTabs` and `SidebarContent`, exposing `setActiveTab('sync' | 'history')` for status-bar and ribbon navigation.
- `HistoryDiffView.ts` — `HistoryDiffView` (`VIEW_TYPE_HISTORY_DIFF`) mounting `DiffView` and restoring historical versions non-destructively via `SyncCore.revert(filePath, frontiers)`.
