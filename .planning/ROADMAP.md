# Project Roadmap: Obsidian P2P Connectivity Stabilization

## Milestone 1: Fundamental Reliability (Current)

### Phase 1: Diagnostic Visibility & Enhanced Logging
Add deep visibility into the connection lifecycle to identify why peers fail to find each other on LAN.
- [ ] Implement `LoggerService` enhancements for network tracing.
- [ ] Add signaling state events to `ProviderManager`.
- [ ] Create a Connectivity Debug View in Obsidian settings.

### Phase 2: Robust LAN Discovery & Connection
Ensure peers can connect even when multicast/UDP is blocked or unreliable.
- [ ] Implement "Manual Server IP" fallback in settings.
- [ ] Add exponential backoff to Trystero signaling reconnection.
- [ ] Fix initialization race conditions between `LocalServerService` and `LANDiscoveryService`.

### Phase 3: Signaling Hardening & Fallbacks
Optimize the signaling layer to be more resilient and less chatty.
- [ ] Refactor MQTT to be strictly signaling-only (offload Loro data to direct P2P).
- [ ] Implement "Hybrid Signaling": Use MQTT to exchange LAN IPs when UDP discovery fails.
- [ ] Add peer heartbeat and stale connection cleanup.

### Phase 4: Sync Convergence & Conflict Polish
Ensure data flows reliably once the connection is established.
- [ ] Fix missing sync triggers after rapid bursts of changes.
- [ ] Validate conflict resolution renames are correctly reflected on all peers.
- [ ] Implement "Resync All" manual trigger for recovery.

### Phase 5: Sync Reliability Fixes
Resolve critical bugs in structural reconciliation and debug logging.
- [ ] Fix `TreeID not found` crash in `dumpTree`.
- [ ] Fix tombstone path collisions in `VaultSyncService`.
- [ ] Add regression tests for delete/re-add cycles.

## Milestone 2: Performance & Stability Hardening (ACTIVE)
**Goal**: Eliminate high idle CPU usage and optimize network throughput.

### Phase 1: Presence Storm Mitigation
- [ ] Fix redundant presence broadcasts in `LoroProvider`.
- [ ] Track `lastSentPresence` to deduplicate ephemeral updates.

### Phase 2: Persistent Metadata Decoupling
- [ ] Decouple peer-metadata heartbeats from persistent `doc.commit()`.
- [ ] Stop heartbeats from triggering vault-wide `applyToDisk` reconciliation.

### Phase 3: Binary Serialization Optimization
- [ ] Replace `Array.from()` with direct `Uint8Array` transport in Trystero.
- [ ] Optimize manifest and snapshot data paths.

### Phase 4: Hash-Based Vault Reconciliation
- [ ] Implement `syncedHashes` cache in `VaultSyncService`.
- [ ] Skip file I/O for unchanged CRDT nodes.

## Milestone 3: Architecture Refactor — Clean Layer Boundaries (ACTIVE)

**Goal**: Decouple the CRDT, network, and editor layers so the codebase is maintainable,
open-source friendly, and ready for new features (folder scoping, room ACLs, Canvas blocks).

**Context**: See `.planning/notes/architecture-layered-crdt-network-editor.md` for the full
design decision and model comparison (BlockSuite vs Automerge-repo style).

**Non-negotiable invariants after this milestone:**
- Nothing below `VaultReconciler` imports from `obsidian`
- Nothing below `SyncEngine` imports from `trystero` or any transport library
- `Bootstrapper` is the ONLY place that instantiates and wires concrete implementations
- `IDocStorage` is hierarchical (subdoc-aware) from day one

### Phase 1: Introduce IFileSystem and VaultReconciler (DONE)
Extract all `this.app.vault.*` calls from `VaultSyncService` behind an `IFileSystem` interface.
- [x] Define `IFileSystem` interface (`read`, `write`, `delete`, `rename`, `list`, `watch`, `ensureFolder`)
- [x] Implement `ObsidianFileSystem implements IFileSystem` (all Obsidian vault calls live here)
- [x] Rename `VaultSyncService` → `VaultReconciler`, replace all direct `app.vault.*` with `IFileSystem` calls
- [x] Remove `App`, `Plugin`, `TFile` imports from `VaultReconciler`
- [x] Update `Bootstrapper` to construct `ObsidianFileSystem` and inject it

### Phase 2: Introduce IDocStorage (hierarchical)
Reshape `IndexedDBBlobStorage` / `NoteBlobService` behind a single hierarchical interface.
- [x] Define `IDocStorage` interface (`load`, `save`, `getVersionVector`, `loadSubdocs`, `remove`)
- [x] Implement `IndexedDBDocStorage implements IDocStorage`
- [x] Update `SyncEngine` / `SyncOrchestrator` to depend on `IDocStorage` only
- [x] Ensure subdoc-aware API is present even if only root+note docs are used initially

### Phase 3: Introduce INetworkAdapter and TrysteroAdapter
Wrap the Trystero room behind a clean adapter; make strategy (mqtt/local/nostr) a config value.
- [ ] Define `INetworkAdapter` interface (`send`, `broadcast`, `onMessage`, `onPeerJoin`, `onPeerLeave`)
- [ ] Define `SyncMessage` discriminated union covering all protocol message types
- [ ] Implement `TrysteroAdapter implements INetworkAdapter`
- [ ] `TrysteroAdapter` accepts `NetworkConfig { strategy: 'mqtt'|'local'|'nostr', roomName: string, ... }`
- [ ] Move Loro sync PROTOCOL (handshake, manifests, VV delta, panic) into `SyncEngine`
- [ ] Update `ProviderManager` / `LoroProvider` to use `INetworkAdapter` only

### Phase 4: Bootstrapper as Sole Wiring Point
Make `Bootstrapper` the only file that imports both Obsidian and the concrete implementations.
- [ ] Bootstrapper constructs: `ObsidianFileSystem`, `IndexedDBDocStorage`, `TrysteroAdapter`
- [ ] Bootstrapper injects via interfaces into: `VaultReconciler`, `SyncEngine`
- [ ] Audit all files: remove any cross-layer concrete imports
- [ ] Verify: `grep -r "from 'obsidian'" src/services/` returns zero results

### Phase 5: Open Source Preparation
- [ ] Add `CONTRIBUTING.md` explaining the layer model
- [ ] Add architecture diagram to `README.md`
- [ ] Add layer-boundary integration tests (mock INetworkAdapter, mock IDocStorage)

### Phase 6: Real-time Collaborative Sync Protocol
Implement high-frequency "Push Everything" transport with Greedy Batching.
- [x] Implement `GreedyBatcher` utility for unified transport.
- [x] Wire `note:local-update` to `GreedyBatcher` in `SyncOrchestrator`.
- [x] Implement `n-push` action in `TrysteroAdapter`.
- [ ] Add Active Note Guard (Idle + Heartbeat) to `SyncOrchestrator`.
- [ ] Refactor Manifest Handshake to run as a background "Healer".

## Future Milestones
## Milestone 5: Sync Visibility & Sidebar Command Center (ACTIVE)
**Goal**: Provide full transparency and control over the P2P sync lifecycle through UI enhancements.

### Phase 1: Sidebar Dashboard & Status Hero
- [ ] Implement `SyncStatusHero` for global connectivity health.
- [ ] Implement `PendingSyncList` for active transfer tracking.
- [ ] Add "Force Re-scan" manual recovery trigger.

### Phase 2: File Explorer Status Badges
- [ ] Implement `FileExplorerStatus` service for DOM injection.
- [ ] Add "Amber" (Pending) and "Green" (Safe) sync indicators to file tree.

### Phase 3: Discovery Channel & Peer Transparency
- [ ] Show real-time transport reporting (LAN vs. MQTT) per peer.
- [ ] Enhance `RoomView` with active signaling channel status.

### Phase 4: Actionable History & Time Travel
- [ ] Implement commit grouping in the history feed.
- [ ] Add "Restore Version" functionality to history entries.

## Future Milestones
- **Milestone 6**: Hybrid Transport & S3 Durability (see `.planning/seeds/hybrid-transport-and-s3.md`)
- **Milestone 7**: Mobile App Porting.
- **Milestone 8**: Folder-Scoped Sync & Room ACLs (see `.planning/seeds/folder-scoped-sync.md`)
- **Milestone 9**: Canvas Collaboration — Miro-like board sync (see `.planning/notes/architecture-canvas-crdt.md`)
- **Milestone 10**: Alternative Transports (Bluetooth, server hub-and-spoke).

---

## Decision Log

Architectural decisions made during exploration sessions, captured here for contributor context.
Full rationale in the linked architecture notes.

| Date | Decision | Chosen | Rejected | Rationale |
|---|---|---|---|---|
| 2026-04-24 | Layer boundary model | Automerge-repo style: separate `IDocStorage` + `INetworkAdapter` | BlockSuite `DocSource` (unified) | Loro's sync protocol is stateful and peer-addressed; `pull/push/subscribe` doesn't capture frontiers handshakes, panic/recovery, or probe responses. Network and storage have fundamentally different contracts. |
| 2026-04-24 | Vault hierarchy CRDT type | `LoroTree` | `LoroMap` with `parentId` refs | Vault structure requires CRDT-safe move semantics, orphan prevention, and tombstone handling. `LoroMap` + `parentId` (Yjs/Relay pattern) is a workaround for Yjs's lack of a tree type. We have `LoroTree`. |
| 2026-04-24 | `IDocStorage` shape | Hierarchical (subdoc-aware: `loadSubdocs`) | Flat key-value only | Current: root doc + per-note docs. Future: Canvas embedded note subdocs. Subdoc-aware API costs nothing now and avoids a breaking interface change later. |
| 2026-04-25 | Canvas CRDT data model | `LoroMap` (flat, matches Canvas JSON spec) | `LoroTree` for group hierarchy | Obsidian Canvas JSON has no `parentId` field — group membership is spatial, not hierarchical. `LoroTree` would create a two-ID mapping problem (Canvas UUID + LoroTree ID) with no API-level payoff. If Canvas spec ever adds `parentId`, the migration is: add one field to `LoroMap`. |
| 2026-04-25 | Canvas text card content | `LoroText` per card (named by Canvas UUID) | String field in `LoroMap` | LWW on a text field loses keystrokes on concurrent edits. `LoroText` gives character-level CRDT. Relay (No-Instructions/Relay) uses the same pattern with `Y.Text`. |
| 2026-04-25 | Markdown file CRDT type | `LoroText` (full file, no blocks) | Block-level CRDT per paragraph | Obsidian's editor and all third-party plugins expect raw markdown strings. Block IDs would need to be embedded in the file (Logseq-style), breaking compatibility. `LoroText` already gives character-level conflict resolution across the whole file. |
| 2026-04-25 | Offline sync & Durability | Hybrid (WebRTC + Mailbox) + S3 Cold Storage | Pure P2P (WebRTC only) or Pure Server (Redis only) | Pure P2P fails when peers are not online simultaneously ("ships passing in the night"). Pure Server defeats the zero-cost/privacy benefits of P2P. A Multiplexed `INetworkAdapter` uses WebRTC for real-time and a Mailbox (MQTT/Nostr) for async catch-up. S3 handles catastrophic backup and human-readable export. |

Full notes: `.planning/notes/architecture-layered-crdt-network-editor.md`, `.planning/notes/architecture-canvas-crdt.md`, `.planning/seeds/hybrid-transport-and-s3.md`

---

## Backlog

### Phase 999.1: Genesis Deduplication & Identity Handshake (BACKLOG)

**Goal:** Prevent duplicate NodeIDs for the same physical file during brownfield initialization.
**Requirements:** TBD
**Plans:** 0 plans

Plans:
- [ ] Implement handshake protocol during initial scan (promote with /gsd-review-backlog when ready)

