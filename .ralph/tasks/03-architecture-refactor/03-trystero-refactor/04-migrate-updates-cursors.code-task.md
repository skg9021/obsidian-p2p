---
status: closed
created: 2026-05-02
started: 2026-05-03 03:41:52
completed: 2026-05-04 01:58:13
---
# Task: Migrate Updates & Cursors to Multiplexed Channel

## Description
Expand the `SyncMessage` protocol and the `SyncOrchestrator` demultiplexer to route the remaining data types: Loro document updates, cursor movements, and awareness states. This completes the migration of the transport layer to a unified multiplexed channel.

## Technical Requirements
- Extend `SyncMessage` discriminated union in `types.ts` to include `update`, `cursor`, and `awareness` types.
- Update `SyncOrchestrator.handleMessage` to demultiplex and route these new message types to their respective handlers (e.g., applying Loro updates).
- Refactor `SyncOrchestrator` outgoing calls to wrap all data in the `SyncMessage` envelope before sending via `NetworkManager`.
- Ensure all calls to `NetworkManager.send` or `NetworkManager.broadcast` use the new `SyncMessage` structure.

## Acceptance Criteria
- [x] `SyncMessage` types extended for updates, cursors, and awareness.
- [x] `SyncOrchestrator` correctly demultiplexes and routes these messages to their respective internal handlers.
- [x] Integration tests verify full CRDT convergence using the new multiplexed message pipeline.
- [x] `npm test` passes for the affected module.

## Metadata
- **Milestone**: 3
- **Phase**: 3
- **Complexity**: Medium
