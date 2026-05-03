---
status: in-progress
created: 2026-05-02
started: null
completed: null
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
- [ ] `SyncMessage` types extended for updates, cursors, and awareness.
- [ ] `SyncOrchestrator` correctly demultiplexes and routes these messages to their respective internal handlers.
- [ ] Integration tests verify full CRDT convergence using the new multiplexed message pipeline.
- [ ] `npm test` passes for the affected module.

## Metadata
- **Milestone**: 3
- **Phase**: 3
- **Complexity**: Medium
