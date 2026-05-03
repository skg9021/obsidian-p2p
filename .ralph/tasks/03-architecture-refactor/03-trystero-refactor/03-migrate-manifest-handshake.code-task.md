---
status: completed
created: 2026-05-02
started: 2026-05-02
completed: 2026-05-02
---
# Task: Migrate Manifest Handshake to Multiplexed Channel

## Description
Implement the single `makeAction('sync')` channel in `TrysteroAdapter`. Update `SyncOrchestrator` to listen to `NetworkManager` and implement the `switch(msg.type)` demultiplexer *only for Manifests*. This establishes the multiplexing pattern for the rest of the protocol.

## Technical Requirements
- Update `TrysteroAdapter` to use `room.makeAction('sync')` for all outgoing and incoming data.
- Implement the `SyncMessage` demultiplexer in `SyncOrchestrator.handleMessage`.
- Route messages of type `manifest` to the existing manifest handling logic.
- Ensure `SyncOrchestrator` is subscribed to `NetworkManager` events.

## Acceptance Criteria
- [x] `TrysteroAdapter` registers a single `makeAction('sync')` channel for data transmission.
- [x] `SyncOrchestrator` listens to `NetworkManager` and routes messages with type `manifest`.
- [x] Unit/Integration tests prove two instances of `SyncOrchestrator` can exchange and process manifests using a mocked `INetworkAdapter`.
- [x] JSDoc documentation updated for `TrysteroAdapter`, `NetworkManager`, and `SyncOrchestrator`.
- [x] `ARCHITECTURE.md` and `INTEGRATIONS.md` updated to reflect the multiplexed transport layer.
- [x] `npm test` passes for the affected module.

## Metadata
- **Milestone**: 3
- **Phase**: 3
- **Complexity**: Medium
