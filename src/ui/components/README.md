# UI Components

## Overview
Core Svelte components for the P2P sidebar chrome (`SidebarTabs`, `SidebarContent`), room/network/sync status panels (`RoomView`, `NetworkStatus`, `SyncHealth`), legacy history feed (`HistoryViewOld`), and Obsidian icon wrapper (`ObsidianIcon`), organizing tab placeholders and full view components under child packages.

## Interface
- `[HistoryViewOld.svelte:plugin]`: Exported prop `plugin: P2PSyncPlugin | undefined` (reads `$loroState` from `../loroStore`).
- `[NetworkStatus.svelte:loroState]`: Svelte component with no exported props or dispatched events; reactively reads `$loroState.status`, `$loroState.isSyncing`, and `$loroState.roomName`.
- `[ObsidianIcon.svelte:iconId]`: Exported prop `iconId: string` specifying the Obsidian icon name to render.
- `[ObsidianIcon.svelte:className]`: Exported prop `className: string = ""` applied to the wrapper `<span>`.
- `[RoomView.svelte:plugin]`: Exported prop `plugin: any` used to open Obsidian plugin settings.
- `[RoomView.svelte:onLeave]`: Exported callback prop `onLeave: () => void = () => {}` invoked when the `LEAVE` button is clicked.
- `[SidebarContent.svelte:plugin]`: Exported prop `plugin: any` forwarded to the active child view (`SyncView`, `RoomsView`, or `HistoryView`).
- `[SidebarContent.svelte:activeTab]`: Exported prop `activeTab: string = "sync"` selecting the active child view from `./views/`.
- `[SidebarTabs.svelte:activeTab]`: Exported prop `activeTab: string = "sync"` controlling the `.is-active` tab state.
- `[SidebarTabs.svelte:tabChange]`: Dispatches Svelte event `tabChange` with payload `"sync" | "rooms" | "history"` via `createEventDispatcher()` in `setTab(tab)`.
- `[SyncHealth.svelte:plugin]`: Exported prop `plugin: any` used to poll `plugin.loroService.getSyncMetrics` and open conflict files in Obsidian.
- [Sidebar Tab Components](./sidebar/README.md): Static placeholder tab components (`HistoryTab.svelte`, `RoomsTab.svelte`, `SyncTab.svelte`).
- [View Components](./views/README.md): Active sidebar and diff view components (`DiffView.svelte`, `HistoryView.svelte`, `HistoryViewAvatar.svelte`, `HistoryViewTwoLine.svelte`, `RoomsView.svelte`, `SyncView.svelte`).

## Invariants
- `[HistoryViewOld.svelte:getCommitId]`: Commit entries are keyed as `${item.peerId}-${item.lamport}` for diff expansion toggling (`expandedCommitId`).
- `[HistoryViewOld.svelte:isDetached]`: `RESTORE PRESENT` button is only shown when `$loroState.isDetached` is truthy; `.p2p-active-marker` on index `0` is only shown when `i === 0 && !isDetached`.
- `[HistoryViewOld.svelte:historyTitle]`: Defaults `$loroState.historyTitle` to `'Activity Feed'` and `$loroState.history` to `[]`.
- `[NetworkStatus.svelte:statusColors]`: Maps `$loroState.status` values `'connected'`, `'connecting'`, `'disconnected'`, and `'error'` to CSS color variables, falling back to `statusColors.disconnected`; defaults `$loroState.roomName` to `'Offline'`.
- `[ObsidianIcon.svelte:container]`: Wrapper `<span>` uses `style="display: contents;"` to avoid breaking parent flexbox/grid layouts, and only invokes `setIcon` when both `container` and `iconId` are truthy.
- `[RoomView.svelte:localPeers]`: Filters `$loroState.peers` by `p.source === 'local'` for the Local Network section; defaults `$loroState.peers` to `[]` and `$loroState.roomName` to `'Default Vault'`.
- `[RoomView.svelte:peers]`: Mini-avatar strip renders at most 5 peers (`peers.slice(0, 5)`) and displays a `+{peers.length - 5}` overflow badge when `peers.length > 5`.
- `[SidebarContent.svelte:views]`: Valid tab keys are strictly `sync`, `rooms`, and `history` (mapping to `SyncView`, `RoomsView`, `HistoryView`); unrecognized `activeTab` values render nothing (`{#if ActiveView}`).
- `[SidebarTabs.svelte:setTab]`: Navigation bar defines three fixed tab buttons: `sync` (`#backup-btn`, icon `activity`), `rooms` (`#rooms-btn`, icon `user-round`), and `history` (`#history-btn`, icon `history`).
- `[SyncHealth.svelte:formatSize]`: Formats byte counts in base `1024` across `['B', 'KB', 'MB', 'GB']`, returning `'0 B'` for `0`.
- `[SyncHealth.svelte:loroState]`: `HistoryViewOld.svelte`, `NetworkStatus.svelte`, `RoomView.svelte`, and `SyncHealth.svelte` each explicitly evaluate `loroState;` in `<script>` to prevent `'loroState is not defined'` build warnings.

## Side Effects
- `[HistoryViewOld.svelte:toggleDiff]`: Calls `plugin.loroService.getDiff(item.deps, item.frontiers, currentDoc)` when expanding a commit.
- `[HistoryViewOld.svelte:checkout]`: Calls `await plugin.loroService.checkout(item.frontiers, currentDoc)` to check out a historical state.
- `[HistoryViewOld.svelte:returnToPresent]`: Calls `await plugin.loroService.checkoutToLatest(currentDoc)` to return to the latest state.
- `[HistoryViewOld.svelte:broadcastHistory]`: Clicking `View full history` calls `plugin.loroService.broadcastHistory()`.
- `[ObsidianIcon.svelte:setIcon]`: Imperatively clears `container.innerHTML = ""` and mutates DOM contents via Obsidian's `setIcon(container, iconId)`.
- `[RoomView.svelte:openTabById]`: Clicking `Add new room` calls `plugin.app.setting.openTabById(plugin.manifest.id)` to open Obsidian's plugin settings tab.
- `[SidebarTabs.svelte:obsidianIcon]`: Applies the `obsidianIcon` Svelte action (`../utils/actions`) to imperatively render Obsidian SVG icons inside tab buttons.
- `[SyncHealth.svelte:onMount]`: Calls `update()` immediately (invoking `plugin.loroService.getSyncMetrics(peers.length)`), registers a `3000` ms `setInterval(update, 3000)` timer, and clears it with `clearInterval(interval)` on unmount.
- `[SyncHealth.svelte:openFile]`: Clicking a conflict item looks up `plugin.app.vault.getAbstractFileByPath(path)` and either opens it in an Obsidian workspace leaf (`plugin.app.workspace.getLeaf(false)` -> `leaf.openFile(file)`) or shows `new Notice('File not found matching path: ' + path)`.

## Verification
- Run: `npm test`
