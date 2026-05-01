# Phase 3: Abstracting Network Layer (Trystero Adapter)

## Problem Statement

The current networking logic is tightly coupled with the synchronization protocol and the Trystero backend. `loro-trystero-provider.ts` handles both raw P2P connection logic (via Trystero's WebRTC implementation) and complex Loro CRDT version vector math, manifest generation, and update transmission. This makes it impossible to swap out the underlying transport mechanism (e.g., using MQTT or Nostr) without rewriting the entire synchronization protocol. Furthermore, the use of over a dozen distinct Trystero channels for different message types binds the architecture tightly to Trystero's specific implementation of sub-channels (`makeAction`).

## Solution

Decouple the network transport layer from the synchronization protocol by introducing a generic `INetworkAdapter` interface and a `SyncMessage` discriminated union representing the entire P2P wire protocol. 

Rather than writing completely separate adapter logic for each signaling strategy, we will create a single, generic `TrysteroAdapter` class. This class will act as a "dumb" implementation of `INetworkAdapter` that wraps its WebRTC data channels using a single, multiplexed action channel. The `NetworkManager` (replacing `ProviderManager`) will then aggregate **multiple active instances** of this `TrysteroAdapter`, each injected with a different signaling strategy (e.g., one instance for MQTT, one instance for Local WebSocket, and one for public WebRTC/Torrent).

`SyncOrchestrator` will assume responsibility for demultiplexing incoming messages from the `NetworkManager` and routing them to the appropriate protocol handlers.

## User Stories

1. As a developer, I want to define a strict, strongly-typed `SyncMessage` protocol so that the wire protocol is explicit and documented.
2. As a developer, I want the network transport layer (`INetworkAdapter`) to be completely unaware of Loro CRDTs, Version Vectors, and note manifests so that the network adapters are simple to implement.
3. As a developer, I want all P2P protocol messages to be multiplexed over a single transport channel so that future adapters (like raw WebSockets or MQTT) do not have to invent their own complex sub-channel routing systems.
4. As a developer, I want the `SyncOrchestrator` to handle demultiplexing of incoming `SyncMessage`s so that protocol routing logic is centralized alongside the synchronization engine.
5. As a developer, I want a `TrysteroAdapter` that implements `INetworkAdapter` using a single `makeAction('sync')` call so that we can maintain our current WebRTC functionality while discarding legacy Loro logic from the transport layer.
6. As a developer, I want `ProviderManager` to be refactored into `NetworkManager`, which aggregates multiple generic `INetworkAdapter`s so that I can easily inject new network strategies in the future.
7. As a user, I want the plugin to continue syncing flawlessly over WebRTC after the architectural refactor so that my local networks function without interruption.

## Implementation Decisions

- **`INetworkAdapter`:** Will expose simple generic methods: `connect`, `disconnect`, `broadcast(msg)`, `send(msg, peerId)`, `onMessage`, `onPeerJoin`, `onPeerLeave`.
- **Multiple Adapters & Single Channel:** We will create a generic `TrysteroAdapter` that uses a single `makeAction('sync')` pipeline internally. The application will instantiate multiple versions of this adapter simultaneously (`new TrysteroAdapter(joinRoomMqtt)`, `new TrysteroAdapter(joinRoomLocal)`), meaning we get multiple parallel network strategies that all benefit from the same multiplexed channel code.
- **`SyncMessage` Envelope:** We will use a strongly-typed discriminated union for all synchronization messages (e.g., `{ type: 'manifest', payload: ... }`).
- **Protocol Demultiplexing:** `SyncOrchestrator` will register to the `NetworkManager`'s `onMessage` event and use a `switch` statement on `msg.type` to route data to the appropriate internal routines.
- **Clean Cut Migration:** We will fully replace `loro-trystero-provider.ts` with the new multiplexed `trystero-adapter.ts` in one go, rather than supporting a hybrid legacy protocol state. TDD will guide convergence.
- **Bootstrapper:** (Phase 4 scope handled in tandem) The network adapters will be instantiated and injected into `NetworkManager`, eliminating cross-layer concrete dependencies.

## Testing Decisions

- **What makes a good test:** Testing the external behavior of `NetworkManager` routing rather than internal Trystero channel mechanics.
- **Modules tested:** `NetworkManager` will be unit tested to ensure it properly aggregates events from multiple mocked `INetworkAdapter`s. `SyncOrchestrator` will be unit tested to ensure its demultiplexing `switch` statement correctly parses `SyncMessage` envelopes and triggers the appropriate state transitions.
- **Prior art:** We will leverage the existing TDD infrastructure used for Phase 2 (the repository layer).

## Out of Scope

- Implementing entirely new adapters (like Nostr or raw WebSockets without Trystero) is out of scope. Phase 3 focuses solely on the abstraction and refactoring of the existing Trystero providers (MQTT and Local WebSocket).
- Changes to the core CRDT resolution logic (Phase 2 and Phase 1 work remains intact).

## Further Notes

None.
