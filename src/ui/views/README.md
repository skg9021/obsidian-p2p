# Obsidian ItemViews

## Overview
Obsidian `ItemView` wrappers that host Svelte UI components inside Obsidian workspace leaves for the P2P sidebar and historical diff inspection/restoration.

## Interface
- `[HistoryDiffView.ts:VIEW_TYPE_HISTORY_DIFF]`: Exported constant `'p2p-history-diff-view'`.
- `[HistoryDiffView.ts:HistoryDiffView]`: Exported class extending Obsidian `ItemView` with constructor `(leaf: WorkspaceLeaf, plugin: P2PSyncPlugin)` and public methods `getViewType()`, `getDisplayText()`, `getIcon()`, `onOpen()`, `onClose()`, and `setState(state: any, result: ViewStateResult)`.
- `[SidebarView.ts:VIEW_TYPE_P2P_SIDEBAR]`: Exported constant `'p2p-sidebar-view'`.
- `[SidebarView.ts:P2PSidebarView]`: Exported class extending Obsidian `ItemView` with public fields `tabsComponent: SidebarTabs`, `contentComponent: SidebarContent`, `plugin: P2PSyncPlugin`, `activeTab: string` (default `'sync'`), constructor `(leaf: WorkspaceLeaf, plugin: P2PSyncPlugin)`, and public methods `getViewType()`, `getDisplayText()`, `getIcon()`, `onOpen()`, and `onClose()`.

## Invariants
- `[HistoryDiffView.ts:HistoryDiffView.setState]`: Missing `state` properties fall back to defaults: `historicalContent` -> `''`, `currentContent` -> `''`, `fileName` -> `'Unknown File'`, `nodeId` -> `''`, `versionLabel` -> `'a previous version'`.
- `[HistoryDiffView.ts:HistoryDiffView.render]`: Restore action only executes if both `this.nodeId` and `this.plugin.loroService` are truthy.
- `[HistoryDiffView.ts:HistoryDiffView.render]`: `DiffView` is mounted into `this.containerEl.children[1]` after clearing that container.
- `[HistoryDiffView.ts:HistoryDiffView.onClose]`: Mounted `this.component` is destroyed on close if present.
- `[SidebarView.ts:P2PSidebarView.onOpen]`: `onOpen()` does not await `initializeView(loadingEl)` so Obsidian layout restoration is not blocked.
- `[SidebarView.ts:P2PSidebarView.initializeView]`: `SidebarTabs` and `SidebarContent` are only mounted when `this.plugin.bootstrapper` is truthy and `await this.plugin.bootstrapper.waitUntilReady()` resolves truthy; otherwise initialization aborts with an error message in `loadingEl`.
- `[SidebarView.ts:P2PSidebarView.initializeView]`: `SidebarTabs` is mounted on `this.containerEl` anchored before `this.contentEl`, while `SidebarContent` is mounted inside `this.contentEl`.
- `[SidebarView.ts:P2PSidebarView.initializeView]`: `activeTab` defaults to `'sync'` (`[SidebarView.ts:P2PSidebarView.activeTab]`) and `tabChange` events synchronize `activeTab` across both `tabsComponent` and `contentComponent` via `$set`.
- `[SidebarView.ts:P2PSidebarView.onClose]`: Both `tabsComponent` and `contentComponent` are destroyed on close if present.

## Side Effects
- `[HistoryDiffView.ts:HistoryDiffView.render]`: Empties `this.containerEl.children[1]` and mounts a `DiffView` Svelte component into the DOM.
- `[HistoryDiffView.ts:HistoryDiffView.render]`: `onRestore` callback writes restored text via `await this.plugin.loroService.setText(this.nodeId, content, message)`, displays an Obsidian `Notice`, and detaches the leaf via `this.leaf.detach()`; on failure logs via `console.error` and displays an error `Notice`.
- `[HistoryDiffView.ts:HistoryDiffView.setState]`: Updates `this.component` props via `$set` (if mounted) and calls `(this.leaf as any).updateHeader()` if defined.
- `[HistoryDiffView.ts:HistoryDiffView.onClose]`: Destroys the mounted `DiffView` Svelte component via `$destroy()`.
- `[SidebarView.ts:P2PSidebarView.onOpen]`: Empties `this.contentEl`, logs via `logger.debug`, creates and styles a `.p2p-loading` DOM element, and starts unawaited async `initializeView(loadingEl)`.
- `[SidebarView.ts:P2PSidebarView.initializeView]`: Awaits `this.plugin.bootstrapper.waitUntilReady()`, logs via `logger.info`/`logger.error`, mutates or removes `loadingEl`, empties `this.contentEl`, mutates inline styles on `this.containerEl` and `this.contentEl`, mounts `SidebarTabs` and `SidebarContent` Svelte components, and subscribes to `tabsComponent.$on('tabChange', ...)`.
- `[SidebarView.ts:P2PSidebarView.onClose]`: Destroys `tabsComponent` and `contentComponent` via `$destroy()`.

## Verification
- Run: `npm test`
