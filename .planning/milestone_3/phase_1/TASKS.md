# Implement Strict IDestroyable Lifecycle (COMPLETED)
Type: AFK
Blocked by: None
What to build: Add the IDestroyable interface and offRemoteChange to ISyncableDocument. Implement destroy() in LoroSyncableDocument (unsubscribe Loro), SyncOrchestrator (clear EventRefs), and VaultReconciler (stop watcher). Finally, update P2PBootstrapper to sequentially destroy all services when the plugin unloads, preventing zombie listeners and memory leaks.

# Refactor CRDT Boot Sequence Phase Shift (COMPLETED)
Type: AFK
Blocked by: None (can be done in parallel, though it modifies bootstrapper.ts)
What to build: Move the doc.initialize() call in P2PBootstrapper from Phase 2 to Phase 4 (after auditDisk()). This ensures that the local filesystem changes (like offline edits) are reconciled before the CRDT starts listening for events, fixing the bug where local edits were immediately overwritten during boot.

# Implement Force-Flush for Sync Manifests (COMPLETED)
Type: AFK
Blocked by: None
What to build: Update NoteBlobService.flushAll() to successfully persist local metadata (persistNoteMeta) along with the snapshot. Then, update SyncOrchestrator.broadcastManifest() to await this.noteBlob.flushAll() before building the network manifest. This guarantees that peers always receive the most up-to-date hashes and frontiers, resolving the stale manifest race condition.