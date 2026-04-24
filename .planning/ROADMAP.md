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

## Future Milestones
- **Milestone 3**: Mobile App Porting.
- **Milestone 4**: Bluetooth / Alternative Transports.
