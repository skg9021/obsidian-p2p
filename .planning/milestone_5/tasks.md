# Milestone 5 Tasks: Sync Visibility & Sidebar Command Center

This document tracks the vertical slices for Milestone 5. Each slice is an end-to-end "tracer bullet" that delivers a verifiable piece of functionality across all layers.

---

## [ ] Slice 0: Sidebar UI Mockup & Layout
- **Type**: **HITL**
- **Goal**: Create the visual skeleton of the "Command Center" in the sidebar using placeholder data.
- **Scope**:
    - Implement `SyncStatusHero.svelte` with mocked 'Connected', 'Syncing', and 'Offline' states.
    - Create `PendingSyncList.svelte` displaying mocked 'Amber' notes.
    - Update `HistoryView.svelte` to show grouped 'Session' entries and a mocked 'Restore' button.
    - Ensure all components follow the shared CSS design tokens (`src/ui/design-tokens.css`).
- **Tracer Bullet**: Open the sidebar in Obsidian and verify the dashboard layout, aesthetics, and placement of new elements.

## [ ] Slice 1: Global Status & Hero Engine Wiring
- **Type**: **AFK**
- **Blocked by**: Slice 0
- **Goal**: Replace mock Hero data with real aggregate state from the sync engine.
- **Scope**:
    - `SyncOrchestrator` reports aggregate `isSyncing` and `ConnectionStatus` to `loroStore`.
    - `SyncStatusHero.svelte` consumes the real store data.
    - Implement the 'Force Re-scan' logic in the engine and wire it to the Hero's button.
- **Tracer Bullet**: Edit a note locally -> Hero status immediately transitions to "Syncing..." and back to "Synced" once manifest broadcast completes.

## [ ] Slice 2: File Explorer Status Badges (End-to-End)
- **Type**: **HITL** (Review badge design)
- **Goal**: Implement the 'Amber' and 'Green' sync status indicators in the Obsidian File Explorer.
- **Scope**:
    - Implement `FileExplorerStatus.ts` for DOM injection into explorer leaves.
    - Engine: Track 'Ack' status in `SyncOrchestrator` (Green if matched by peer manifest, Amber otherwise).
    - CSS: Define `.p2p-sync-amber` and `.p2p-sync-green` styles.
- **Tracer Bullet**: Edit a file -> See the Amber badge in the file tree. Peer syncs -> Badge turns Green.

## [ ] Slice 3: Discovery Channel & Peer Transparency
- **Type**: **AFK**
- **Goal**: Show real-time transport reporting (LAN vs. MQTT) in the UI.
- **Scope**:
    - `ProviderManager` exposes transport `source` (local/internet) for each peer.
    - `RoomView.svelte` and `SyncStatusHero` show icons/text for active signaling channels.
- **Tracer Bullet**: Peer list shows "Local Network" or "Internet Relay" badges based on discovery method.

## [ ] Slice 4: Pending List & History Logic Wiring
- **Type**: **AFK**
- **Blocked by**: Slice 0
- **Goal**: Wire the "Pending Sync" list and implement "Time Travel" restoration.
- **Scope**:
    - `PendingSyncList.svelte` displays real data from `SyncOrchestrator.pendingNoteSyncs`.
    - Implement `LoroService.restoreVersion(frontiers)` to revert a note to a past state.
    - Implement debounced commit grouping in the history feed.
- **Tracer Bullet**: Browse history -> See grouped entries. Click "Restore" -> Note content reverts to that specific historical state.
