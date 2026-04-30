# PRD: Real-time Collaborative Sync Protocol (Milestone 3.1 Hardening)

## Problem Statement

The current synchronization architecture relies on a manifest-based handshake ("Pull model") for note content. While robust and efficient for offline reconciliation, it introduces a perceptible delay (1-5 seconds) for real-time collaboration. Peers do not see each other's changes until a manifest pulse or active note change occurs. Users expect a "Google Docs-like" experience where active note edits are reflected near-instantly, while maintaining the stability and safety of the structural CRDT root.

## Solution

Implement a **Hybrid Push-Pull Architecture** that prioritizes real-time delivery of note deltas while retaining the manifest handshake as a safety net. This is achieved through:
1.  **Push-Everything Model**: Every local note change is broadcast immediately to peers.
2.  **Greedy Batching**: A high-performance transport mechanism that sends the first keystroke instantly (0ms latency) and batches subsequent high-frequency changes into a single packet to prevent network congestion.
3.  **Smooth Convergence**: An application layer that prevents UI flicker in the active note by waiting for user idle or a periodic "hard heartbeat."
4.  **Handshake Healing**: A background periodic manifest exchange that detects and repairs any packets dropped by the unreliable P2P network.

## User Stories

1.  As an Obsidian user, I want my edits to appear on my peer's screen instantly, so that we can collaborate on the same note without lag.
2.  As a user with a large vault, I want background changes (like auto-tagging or bulk renames) to sync efficiently without crashing my mobile app.
3.  As a mobile user, I want the system to handle bursts of data from my desktop peer gracefully, so that my app remains responsive.
4.  As a collaborator, I want to see a peer's text appearing every few seconds even if they are typing a very long paragraph, so I know they are still active.
5.  As a user on a flaky network, I want the system to automatically fix any missing sync data in the background, so I don't have to worry about "drift."
6.  As a user, I want the UI to remain smooth and my cursor to stay in place even when remote changes arrive in my active note.
7.  As a developer, I want a single, unified protocol for sending note updates, so the codebase remains simple and maintainable.

## Implementation Decisions

### 1. Unified Push Protocol
- **Unified `n-push` Message**: All note content updates will be sent via a single `n-push` action.
- **List-Based Payload**: Every `n-push` payload will be a list of `(nodeId, binaryDelta)` pairs, allowing for both individual keystrokes and bulk batches to share the same code path.

### 2. Greedy Batching Engine
- **Module**: `GreedyBatcher`
- **Logic**: 
    - **First-Touch Instant**: The first change in a window is sent immediately.
    - **Buffered Window**: Once the first change is sent, a 300ms window opens where all subsequent changes are collected.
    - **Flush**: When the timer expires, all collected changes are sent as one `n-push` batch.

### 3. Application Strategy
- **Active Note Guard**: To prevent "cursor jumping," remote updates to the note currently open in the active leaf will use a **500ms Idle Timer**.
- **Forced Heartbeat**: If a user types continuously for more than **2 seconds**, the system will force-apply pending remote updates to ensure the views don't diverge too far.
- **Background Application**: Updates for any note *not* currently open will be applied instantly to the local IndexedDB and Loro cache.

### 4. Healing Layer
- **Manifest Heartbeat**: The existing `n-manifest` protocol will run as a background task (every 60s).
- **Mismatch Detection**: If a manifest hash differs from local state, the peer will initiate a standard Stage 2 (Version Vector) pull request to heal the gap.

### 5. "Ghost" Buffer
- **Logic**: If an `n-push` update arrives for a `nodeId` that is not yet known to the Structural Root, it will be stored in a temporary 5-second buffer.
- **Reconciliation**: Once the `loro-upd` (Structural) arrives and creates the node, the buffered content update is applied immediately.

## Testing Decisions

### 1. Dropped Packet Simulation (The "Healer" Test)
- **Goal**: Verify that the Manifest Handshake correctly identifies and repairs a note that missed its "Push" update.
- **Method**: Mock the network provider to drop a specific `n-push` message, then verify that the periodic handshake triggers a recovery.

### 2. Batching Efficiency Test
- **Goal**: Verify that 100 simultaneous note edits result in significantly fewer than 100 network packets.
- **Method**: Simulate a bulk update and count the number of calls to the underlying transport's `send` method.

### 3. Active Note Idle Test
- **Goal**: Verify that remote changes don't apply while the local user is typing, but do apply once they stop.
- **Method**: Trigger a remote update, simulate local keystrokes, and verify the `NoteBlobService` wait state.

## Out of Scope
- **Real-time Cursor Presence**: Showing "who is where" in the note (Milestone 4).
- **Note-level Conflict UI**: Manual diff-view for note content (Milestone 5).
- **Binary File Real-time Push**: Large assets will continue to use the chunked File Transfer service.

## Further Notes
- This architecture prioritizes "Eventual Consistency with a High-Speed Fast-Path."
- The `DEV_CONFIG` will be updated to expose the batching and idle timers for tuning.
