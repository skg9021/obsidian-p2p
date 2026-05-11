# History Collator

The `HistoryCollator` is responsible for grouping raw Loro CRDT edits into human-readable "sessions" in the UI.

## How it works

The collator takes a list of `HistoryItem` objects and groups them into `CollatedSession` objects based on temporal activity.

### Session Grouping Rules
A new session is started if:
1.  **Idle Gap**: There is a gap of more than 2 minutes between edits.
2.  **Active Window**: A single session exceeds 10 minutes in total duration.

Edits from different users (peers) can be grouped into the same session if they occur within the same time window, showing collaboration in real-time.

### Implementation Details

#### Stable Session IDs
To prevent the UI from "auto-collapsing" or flickering when new edits arrive, session IDs are based on the **oldest item** in each session.

- **Process Flow**: Items are sorted by timestamp ascending (oldest first).
- **ID Generation**: The first item encountered that starts a session provides the ID: ``session-${item.peerId}-${item.lamport}``.
- **Stability**: As new, newer edits arrive, they are added to the session but do not change the session's start point (the oldest item). Thus, the ID remains stable, allowing Svelte to preserve local component state (like expanded/collapsed).

#### UI Display
Although processed oldest-to-newest for stability, the final list is reversed so that the newest sessions appear at the top of the history panel. Inside each session, edits are also sorted newest-to-oldest.

## UI Components

### HistoryViewAvatar
A compact view showing a timestamp, a brief summary, and avatars of the editors involved in the session.

### HistoryViewTwoLine
An expanded view showing the same information but with full names of the editors.

## Technical Notes

- **Icons**: Collapsible items use the `chevron-down` icon as a base. Obsidian's `.is-collapsed` class applies a `-90deg` rotation, which correctly transforms the down chevron into a right chevron for the collapsed state.
