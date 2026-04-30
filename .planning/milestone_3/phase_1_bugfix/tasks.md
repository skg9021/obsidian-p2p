# Phase 6: Real-time Collaborative Sync Protocol

- [ ] Task 1: The Greedy Batching Engine (#1)
- [ ] Task 2: Unified `n-push` Transport (#2)
- [ ] Task 3: Real-time "Note Pulse" (Global Push) (#3)
- [ ] Task 4: Active Note Smoothness (Idle & Heartbeat) (#4)
- [ ] Task 5: The "Ghost" Buffer Reconciliation (#5)
- [ ] Task 6: Background Manifest Healing Loop (#6)

---

## Issue #1: The Greedy Batching Engine
### What to build
A standalone utility class `GreedyBatcher<T>` that implements the "First-touch instant, subsequent batched" logic. It should accept individual items and emit them as arrays.

### Acceptance criteria
- [ ] First item pushed to an empty batch is emitted immediately (0ms latency).
- [ ] Subsequent items within a 300ms window are collected into a single batch.
- [ ] Batch is flushed automatically after 300ms of the first item's arrival.
- [ ] Window resets correctly after flush.
- [ ] Unit tests covering edge cases (rapid fire, slow fire, empty calls).

### User stories covered
- **US1**: Instant collaboration without lag.
- **US3**: Mobile responsiveness by preventing network congestion.

### Blocked by
- None - can start immediately

---

## Issue #2: Unified `n-push` Transport
### What to build
Extend the networking layer (`INetworkAdapter` and `TrysteroAdapter`) to support a new `n-push` action. This action will carry a batch (array) of Loro updates to minimize the number of P2P messages.

### Acceptance criteria
- [ ] `TrysteroAdapter` supports broadcasting `n-push` messages.
- [ ] `ProviderManager` correctly routes incoming `n-push` payloads to the reconciler.
- [ ] Payload is type-safe (e.g., `Array<{noteId: string, update: Uint8Array}>`).
- [ ] Receiving a batch triggers a single reconciliation pass where possible.

### User stories covered
- **US3**: Efficient transport for large bursts of data.
- **US7**: Unified and maintainable codebase for developers.

### Blocked by
- Blocked by #1

---

## Issue #3: Real-time "Note Pulse" (Global Push)
### What to build
Orchestrate the end-to-end flow from a local note edit to a network broadcast. This connects `NoteBlobService` events to the `GreedyBatcher` and finally to the `n-push` transport.

### Acceptance criteria
- [ ] `SyncOrchestrator` listens to `note:local-update` events.
- [ ] Events are fed into the `GreedyBatcher`.
- [ ] On batch flush, `SyncOrchestrator` calls the network adapter's `n-push`.
- [ ] Verified via logs: Keystrokes trigger immediate then batched P2P messages.

### User stories covered
- **US1**: Real-time appearance of edits on peer screens.
- **US4**: Visibility of peer activity during long typing sessions.

### Blocked by
- Blocked by #2

---

## Issue #4: Active Note Smoothness (Idle & Heartbeat)
### What to build
Implement the "Convergence Protection" logic. Incoming remote updates for the note currently being edited by the user should be buffered to avoid UI flicker and cursor jumps.

### Acceptance criteria
- [ ] Incoming `n-push` for the active note is held in a "Pending Remote" queue.
- [ ] Remote changes are applied after a 500ms idle period (no local keystrokes).
- [ ] Remote changes are forced-applied after 2s even if the user is still typing (Hard Heartbeat).
- [ ] Verification: Cursor position remains stable during high-concurrency typing.

### User stories covered
- **US6**: Smooth UI and stable cursor during remote synchronization.

### Blocked by
- Blocked by #3

---

## Issue #5: The "Ghost" Buffer Reconciliation
### What to build
A short-term memory buffer in the `SyncOrchestrator` to handle the race condition where content updates (`n-push`) arrive before the note's structural metadata (manifest).

### Acceptance criteria
- [ ] Updates for unknown Note IDs are stored in a "Ghost Buffer" map.
- [ ] Buffered updates are applied immediately when the corresponding note ID appears in a manifest.
- [ ] Buffered items are pruned after 5 seconds to prevent memory leaks.

### User stories covered
- **US1**: Immediate application of updates even if structural data is slightly delayed.
- **US5**: Automatic handling of out-of-order network packets.

### Blocked by
- Blocked by #3

---

## Issue #6: Background Manifest Healing Loop
### What to build
Refactor the existing manifest handshake to serve as a high-level background "Healer". It should periodically compare state hashes to detect and repair any packets dropped by the real-time push mechanism.

### Acceptance criteria
- [ ] A background timer (default 60s) triggers a manifest exchange.
- [ ] If hashes differ, the standard manifest-pull reconciliation is triggered.
- [ ] Loop is silent and does not interrupt the user or the real-time push flow.

### User stories covered
- **US5**: Resilience and automatic healing of "drift" on flaky networks.

### Blocked by
- Blocked by #3
