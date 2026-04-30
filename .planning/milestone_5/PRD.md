## Problem Statement

Users of the P2P Obsidian plugin currently lack visibility into the synchronization lifecycle. They cannot easily tell if a specific note has been successfully shared with peers, which discovery channels (LAN vs. Internet) are facilitating the connection, or how to recover from accidental edits or sync desynchronization. The existing "History" and "Rooms" views are too granular or passive, failing to provide a cohesive "Command Center" experience.

## Solution

Implement a comprehensive "Sync Command Center" in the sidebar and native-feeling status indicators in the Obsidian File Explorer. This solution provides a high-level "Hero" status for immediate feedback, granular network reporting, and actionable history with "Time Travel" (Restore) capabilities.

## User Stories

1. As a user, I want to see a prominent "Sync Hero" in the sidebar so that I can instantly verify the overall health of my connection (Connected/Offline/Syncing).
2. As a user, I want to see the specific discovery channels (e.g., "Local Network" or "Internet Relay") being used for each room, so I can manage my privacy and performance expectations.
3. As a user, I want an "Amber" badge to appear next to files in the Obsidian File Explorer when I make changes that haven't yet been acknowledged by a peer.
4. As a user, I want the badge to turn "Green" once at least one peer has confirmed receipt of my changes, providing me with "Safe to Close" confidence.
5. As a user, I want to see a "Pending Sync" list in the sidebar that shows exactly which files are currently being transferred or broadcast.
6. As a user, I want a "Force Re-scan" button to trigger a full manifest broadcast, allowing me to manually resolve rare edge cases where sync seems stuck.
7. As a user, I want history entries to be grouped by session or peer, so I can browse meaningful changes rather than character-by-character edits.
8. As a user, I want to be able to "Restore" a previous version of a note from the history view, enabling me to "Time Travel" back to a known good state.
9. As a user, I want the UI to be lightweight and follow Obsidian's native aesthetics, ensuring it doesn't distract from my writing workflow.

## Implementation Decisions

- **Sync Status Logic**: 
    - **Amber (Pending)**: Defined as any file where the local Loro frontiers are more recent than the frontiers reported by all currently connected peers in their last manifest exchange.
    - **Green (Safe)**: Defined as any file where at least one online peer has reported a frontier that matches or succeeds the local version.
- **Modules & Components**:
    - `FileExplorerStatus`: A dedicated service to manage DOM injection and icon lifecycle in the Obsidian File Explorer.
    - `SyncStatusHero`: A Svelte component providing the aggregate state and quick actions.
    - `PendingSyncList`: A reactive list derived from the `SyncOrchestrator`'s internal queue.
- **State Management**:
    - Expand `loroStore.ts` to include a `syncStatuses` Map (NoteID -> Status) and `discoveryStatus`.
    - `SyncOrchestrator` will emit specialized "Manifest Ack" events to update these statuses without re-reading the entire vault.
- **History Grouping**:
    - Implement a "Debounced Grouping" strategy in the `HistoryView` to squash rapid-fire commits from the same device into a single "Session" entry.
- **Restoration**:
    - Use Loro's `checkout` and `export_snapshot` capabilities to overwrite the current note state with the selected historical version vector.

## Testing Decisions

- **Sync Status Transitions**: Integration tests will verify that a note transitions `Idle -> Amber -> Green` correctly during a simulated multi-peer handshake.
- **DOM Injection Safety**: The `FileExplorerStatus` will be tested for "leak-proof" operation, ensuring it correctly removes badges when the plugin is disabled or a file is deleted.
- **History Grouping**: Unit tests will verify the grouping logic against a stream of timestamped commits.

## Out of Scope

- **Real-time Cursor Presence**: While cursors are synced, displaying them in a "Global Presence" sidebar view is deferred to a later release.
- **Fine-grained Merge UI**: This release provides "Restore" (full overwrite to past version) rather than a line-by-line merge conflict tool.
- **Multi-Room Support**: The UI will be built to *display* multiple rooms in the future, but functional logic remains constrained to a single active room for now.

## Further Notes

- This PRD aligns with the "Obsidian Harmony" design language.
- The "Force Re-scan" functionality is a safety valve for the "Pure Structural Root" architecture introduced in Milestone 3.
