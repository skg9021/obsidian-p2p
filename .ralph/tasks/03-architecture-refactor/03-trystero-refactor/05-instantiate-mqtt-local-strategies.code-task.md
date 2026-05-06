---
status: completed
created: 2026-05-02
started: null
completed: null
---
# Task: Instantiate MQTT & Local Strategies

## Description
Re-use the `TrysteroAdapter` class by instantiating it with the `joinRoomMqtt` and `joinRoomLocal` strategies. Inject them into `NetworkManager` alongside WebRTC, proving that multiple strategies can run in parallel under the new architecture.

## Technical Requirements
- Create instances of `TrysteroAdapter` using MQTT and Local WebSocket strategies.
- Register these instances within the `NetworkManager` during initialization.
- Ensure `NetworkManager` correctly aggregates peer lists and event notifications from all registered adapters.
- Verify that `broadcast` calls correctly propagate to all active adapters.

## Acceptance Criteria
- [ ] `NetworkManager` is injected with WebRTC, MQTT, and Local WebSocket adapters.
- [ ] `NetworkManager` successfully aggregates events and routes outgoing broadcasts to all active adapters.
- [ ] Integration tests confirm a message broadcasted by `SyncOrchestrator` reaches all active adapters.
- [ ] `npm test` passes for the affected module.

## Metadata
- **Milestone**: 3
- **Phase**: 3
- **Complexity**: Medium
