# `src/ui/components/views/` — Tab & Diff Views

## Components
- `SyncView.svelte` — Sync sidebar tab composing `BackupStatus`, `DownloadQueue`, and **Sync now** / **Check bucket** actions backed by `SyncCore`.
- `HistoryView.svelte` — Displays collated edit history for the active note (or vault activity), toggling between avatar and two-line layouts, and opens `HistoryDiffView` using `HistoryService.textAt`.
- `HistoryViewAvatar.svelte` & `HistoryViewTwoLine.svelte` — Collapsible session rows using helpers from `src/core/history/history-utils.ts` and surfacing commit messages such as `"external edit"`.
- `DiffView.svelte` — Semantic diff view (`diff-match-patch`) with copy and restore actions.
