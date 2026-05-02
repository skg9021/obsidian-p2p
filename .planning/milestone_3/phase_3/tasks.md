# Phase 3 Tasks

## Slice 1: Define Network Protocol and Interfaces
Status: Done

### What to build
Create the `INetworkAdapter` interface and the `SyncMessage` discriminated union to define the network boundary. Create a skeleton `NetworkManager` class that will eventually aggregate multiple adapters. This establishes the structural contract without breaking existing code yet.

### Acceptance criteria
- [x] `INetworkAdapter` interface is defined with standard methods (`connect`, `send`, `broadcast`, etc.) and event emitters.
- [x] `SyncMessage` union type is defined with clear literal discriminators for all protocol messages.
- [x] `NetworkManager` skeleton is created with methods to register adapters.
- [x] Unit tests confirm `NetworkManager` can be instantiated.
- [x] Check if `src/utils/logger.ts` is imported at all places.
- [x] Verify build and functionality

### User Stories Covered
- User Story 1: Define a strict, strongly-typed SyncMessage protocol.
- User Story 2: Network transport layer unaware of Loro CRDTs.
- User Story 6: ProviderManager refactored into NetworkManager.

### Blocked by
- None - can start immediately

---

## Slice 2: Implement TrysteroAdapter Core & Peer Discovery
Status: Done

### What to build
Implement `TrysteroAdapter` passing a WebRTC strategy into its constructor. Connect it to `NetworkManager`. Prove end-to-end that basic `onPeerJoin` and `onPeerLeave` events propagate from Trystero up through the `NetworkManager`.

### Acceptance criteria
- [x] `TrysteroAdapter` class implements `INetworkAdapter`.
- [x] Adapter accepts a Trystero `joinRoom` function injection.
- [x] Adapter correctly listens for peer join/leave events and bubbles them up.
- [x] `NetworkManager` unit tests pass, proving it properly aggregates peer events from the adapter.

### User Stories Covered
- User Story 5: TrysteroAdapter implements INetworkAdapter.
- User Story 6: ProviderManager refactored into NetworkManager.

### Blocked by
- Blocked by Slice 1

---

### Slice 3: Migrate Manifest Handshake to Multiplexed Channel
Status: Completed [x]

### What to build
Implement the single `makeAction('sync')` channel in `TrysteroAdapter`. Update `SyncOrchestrator` to listen to `NetworkManager` and implement the `switch(msg.type)` demultiplexer *only for Manifests*. Prove that peers can exchange manifests over the new unified channel.

### Acceptance criteria
- [x] `TrysteroAdapter` registers a single `makeAction('sync')` channel for data transmission.
- [x] `SyncOrchestrator` listens to `NetworkManager` and routes messages with type `manifest`.
- [x] Unit/Integration tests prove two instances of `SyncOrchestrator` can exchange and process manifests using a mocked `INetworkAdapter`.
- [x] JSDoc documentation updated for `TrysteroAdapter`, `NetworkManager`, and `SyncOrchestrator`.
- [x] `ARCHITECTURE.md` and `INTEGRATIONS.md` updated to reflect the multiplexed transport layer.

### User Stories Covered
- User Story 3: P2P protocol messages multiplexed over single channel.
- User Story 4: SyncOrchestrator handles demultiplexing.

### Blocked by
- Blocked by Slice 2

---

## Slice 4: Migrate Updates & Cursors to Multiplexed Channel
Status: Todo

### What to build
Expand the `SyncMessage` protocol and the `SyncOrchestrator` demultiplexer to route the remaining data types: Loro document updates, cursor movements, and awareness states. 

### Acceptance criteria
- [ ] `SyncMessage` types extended for updates, cursors, and awareness.
- [ ] `SyncOrchestrator` correctly demultiplexes and routes these messages to their respective internal handlers.
- [ ] Integration tests verify full CRDT convergence using the new multiplexed message pipeline.

### User Stories Covered
- User Story 3: P2P protocol messages multiplexed over single channel.
- User Story 4: SyncOrchestrator handles demultiplexing.

### Blocked by
- Blocked by Slice 3

---

## Slice 5: Instantiate MQTT & Local Strategies
Status: Todo

### What to build
Re-use the `TrysteroAdapter` class by instantiating it with the `joinRoomMqtt` and `joinRoomLocal` strategies. Inject them into `NetworkManager` alongside WebRTC, proving that multiple strategies can run in parallel.

### Acceptance criteria
- [ ] `NetworkManager` is injected with WebRTC, MQTT, and Local WebSocket adapters.
- [ ] `NetworkManager` successfully aggregates events and routes outgoing broadcasts to all active adapters.
- [ ] Integration tests confirm a message broadcasted by `SyncOrchestrator` reaches all active adapters.

### User Stories Covered
- User Story 3: P2P protocol messages multiplexed over single channel.
- User Story 6: ProviderManager refactored into NetworkManager.

### Blocked by
- Blocked by Slice 4

---

## Slice 6: Verification and Clean-Cut Cleanup
Status: Todo

### What to build
Delete the legacy `loro-trystero-provider.ts` and old strategy files. Swap the `Bootstrapper` to use the new `NetworkManager` pipeline exclusively. Ensure the test suite passes perfectly with the new architecture.

### Acceptance criteria
- [ ] Legacy files `loro-trystero-provider.ts`, `mqtt-strategy.ts`, and `local-strategy.ts` are removed.
- [ ] `Bootstrapper` correctly injects dependencies for the new architecture.
- [ ] The full `npm test` suite passes.
- [ ] WebRTC syncing works flawlessly end-to-end.

### User Stories Covered
- User Story 7: Plugin continues syncing flawlessly over WebRTC.

### Blocked by
- Blocked by Slice 5

---

