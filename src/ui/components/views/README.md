# View Components

## Overview
Svelte view components rendered inside the P2P sidebar tabs and the history diff workspace leaf, including semantic text diff rendering, Loro version history inspection (with two-line and avatar-stacked session rows), and placeholder views for rooms and sync.

## Interface
- `[DiffView.svelte:historicalContent]`: Exported prop `historicalContent: string = ""`.
- `[DiffView.svelte:currentContent]`: Exported prop `currentContent: string = ""`.
- `[DiffView.svelte:fileName]`: Exported prop `fileName: string = ""`.
- `[DiffView.svelte:nodeId]`: Exported prop `nodeId: string = ""`.
- `[DiffView.svelte:onRestore]`: Exported callback prop `onRestore: (content: string) => Promise<void> = async () => {}`.
- `[HistoryView.svelte:plugin]`: Exported prop `plugin: any`.
- `[HistoryViewAvatar.svelte:session]`: Exported prop `session: any` (`CollatedSession | HistoryItem`).
- `[HistoryViewAvatar.svelte:onOpenDiff]`: Exported callback prop `onOpenDiff: (session: any) => void`.
- `[HistoryViewTwoLine.svelte:session]`: Exported prop `session: any` (`CollatedSession | HistoryItem`).
- `[HistoryViewTwoLine.svelte:onOpenDiff]`: Exported callback prop `onOpenDiff: (session: any) => void`.
- `[RoomsView.svelte:default]`: Static placeholder Svelte component with no exported props, events, or callbacks.
- `[SyncView.svelte:default]`: Static placeholder Svelte component with no exported props, events, or callbacks.

## Invariants
- `[DiffView.svelte:diffs]`: Computes diff from `historicalContent || ""` to `currentContent || ""` via `dmp.diff_main` followed by `dmp.diff_cleanupSemantic(diffs)`.
- `[DiffView.svelte:empty-diff-message]`: Renders empty-diff state when `diffs.length === 0 || (diffs.length === 1 && diffs[0][0] === 0 && diffs[0][1].length === 0)`.
- `[DiffView.svelte:handleRestore]`: Guards `onRestore` invocation with `if (onRestore)` before calling `await onRestore(historicalContent)`.
- `[HistoryView.svelte:handleOpenDiff]`: Returns early if `!currentDoc || !currentNodeId || !plugin` or if `frontiers` (`session.nestedEdits?.[0]?.frontiers || session.frontiers`) is missing.
- `[HistoryView.svelte:handleOpenDiff]`: Reads latest document text on a forked copy (`currentDoc.fork()` + `checkoutToLatest()`) to avoid mutating the active `currentDoc` view; checks `getText('text')` first and falls back to `getText(currentNodeId)` when empty.
- `[HistoryView.svelte:handleOpenDiff]`: Reuses the first existing `VIEW_TYPE_HISTORY_DIFF` workspace leaf if available, otherwise opens a new tab leaf via `workspace.getLeaf("tab")`.
- `[HistoryView.svelte:historyData]`: Keys rendered history session rows by `sessionData.id`.
- `[HistoryViewAvatar.svelte:isSession]`: Treats a node as a collapsible session iff `!!session.nestedEdits`; recursively renders `<svelte:self>` children keyed by `getHistoryKey(nested)` only when `isSession && !isCollapsed`.
- `[HistoryViewAvatar.svelte:editors]`: Defaults to a single editor derived from `session.peerId` and `session.peerName` (`getInitials`, `getColor`) when `session.editors` is absent; displays at most 3 avatars plus a `+{editors.length - 3}` overflow badge.
- `[HistoryViewAvatar.svelte:hasSpecialMessage]`: Displays `session.nestedEdits?.[0]?.message` as the session summary when truthy and not `'Edited note content'` or `'Synchronized vault updates'`; otherwise falls back to `session.message || (isSession ? `${session.nestedEdits.length} edits` : "Edit")`.
- `[HistoryViewAvatar.svelte:toggleCollapse]`: Calls `e.stopPropagation()` so collapse toggling does not trigger the parent row's `onOpenDiff` handler.
- `[HistoryViewTwoLine.svelte:isSession]`: Treats a node as a collapsible session iff `!!session.nestedEdits`; recursively renders `<svelte:self>` children keyed by `getHistoryKey(nested)` only when `isSession && !isCollapsed`.
- `[HistoryViewTwoLine.svelte:editors]`: Defaults to a single editor derived from `session.peerId` and `session.peerName` (`getInitials`, `getColor`) when `session.editors` is absent; renders all editors inline with color dots.
- `[HistoryViewTwoLine.svelte:hasSpecialMessage]`: Displays `session.nestedEdits?.[0]?.message` as the session summary when truthy and not `'Edited note content'` or `'Synchronized vault updates'`; otherwise falls back to `session.message || (isSession ? `${session.nestedEdits.length} edits` : "Edit")`.
- `[HistoryViewTwoLine.svelte:toggleCollapse]`: Calls `e.stopPropagation()` so collapse toggling does not trigger the parent row's `onOpenDiff` handler.
- `[SyncView.svelte:button.p2p-nexus-button-primary]`: `Force Reconciliation` button is statically `disabled`.

## Side Effects
- `[DiffView.svelte:$:]`: Logs `historicalContent?.length`, `currentContent?.length`, `nodeId`, and `diffs.length` via `console.log` on reactive updates.
- `[DiffView.svelte:diffs]`: Mutates `diffs` in-place via `dmp.diff_cleanupSemantic(diffs)`.
- `[DiffView.svelte:handleCopyHistorical]`: Writes `historicalContent` to `navigator.clipboard` and shows an Obsidian `Notice`.
- `[DiffView.svelte:handleCopyCurrent]`: Writes `currentContent` to `navigator.clipboard` and shows an Obsidian `Notice` (defined in script, not bound in markup).
- `[DiffView.svelte:handleCopyDiff]`: Writes formatted diff text to `navigator.clipboard` and shows an Obsidian `Notice`.
- `[DiffView.svelte:handleRestore]`: Invokes `onRestore(historicalContent)` callback on click.
- `[HistoryView.svelte:$loroState]`: Subscribes reactively to `loroState` store (`history`, `historyTitle`, `currentDoc`, `currentNodeId`).
- `[HistoryView.svelte:handleOpenDiff]`: Calls `plugin.loroService.getContentAt(...)`, forks `currentDoc`, logs via `logger.warn`/`logger.debug`/`logger.error`, mutates workspace leaf state via `leaf.setViewState({ type: VIEW_TYPE_HISTORY_DIFF, ... })`, and reveals the leaf via `workspace.revealLeaf(leaf)`.
- `[HistoryViewAvatar.svelte:onOpenDiff]`: Invokes `onOpenDiff(session)` on click or `Enter`/`Space` keydown.
- `[HistoryViewAvatar.svelte:obsidianIcon]`: Mutates DOM via Svelte action `use:obsidianIcon={{ iconId: "chevron-down", size: 14 }}`.
- `[HistoryViewTwoLine.svelte:onOpenDiff]`: Invokes `onOpenDiff(session)` on click or `Enter`/`Space` keydown.
- `[HistoryViewTwoLine.svelte:obsidianIcon]`: Mutates DOM via Svelte action `use:obsidianIcon={{ iconId: "chevron-down", size: 14 }}`.

## Verification
- Run: `npm test`
