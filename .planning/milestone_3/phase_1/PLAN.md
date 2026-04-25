# Plan: Milestone 3, Phase 1 — Architectural Refactor

This plan executes the refactoring of the synchronization layer to establish clean boundaries between Obsidian, the Reconciler, and the CRDT.

## Objectives
- Extract all Obsidian-specific code behind `IFileSystem` and `IVaultWatcher`.
- Extract Loro-specific code behind `ISyncableDocument`.
- Unify `VaultSyncService` and `VaultReconciler` into a decoupled `VaultReconciler`.
- Consolidate state into `ReconciliationState`.

## Wave 1: Core Interfaces & State (The Foundation)
- [ ] Define `IFileSystem`, `ISyncableDocument`, `IVaultWatcher` in `src/services/interfaces.ts`.
- [ ] Create `src/services/transfer/reconciliation-state.ts` to manage ID mapping and hash caches.
- [ ] Create `src/services/transfer/vault-filter.ts` for file exclusion logic.

## Wave 2: Platform Adapters (The Bridges)
- [ ] Create `src/adapters/obsidian-filesystem.ts` implementing `IFileSystem`.
- [ ] Create `src/adapters/loro-syncable-document.ts` implementing `ISyncableDocument`.
- [ ] Create `src/adapters/obsidian-vault-watcher.ts` implementing `IVaultWatcher`.

## Wave 3: The New Reconciler (The Brain)
- [ ] Implement `src/services/transfer/vault-reconciler.ts` (The decoupled orchestrator).
- [ ] Port `applyToDisk` (Tree -> Disk) logic with deterministic tie-breaks.
- [ ] Port `handleLocal*` (Disk -> Tree) logic with echo suppression.
- [ ] Port `auditDisk` (Genesis/Offline) logic.

## Wave 4: Integration & Cleanup (The Wiring)
- [ ] Update `src/bootstrapper.ts` to wire new components.
- [ ] Update `src/services/loro.service.ts` to use the new Reconciler.
- [ ] Update `src/services/loro/conflict-resolver.ts` to use new Reconciler interfaces.
- [ ] Update `src/services/sync-orchestrator.ts` to use new Reconciler interfaces.
- [ ] Delete `src/services/loro/vault-sync.service.ts`.
- [ ] Delete `src/services/loro/tree-index.service.ts`.
- [ ] Delete `src/services/transfer/vault-reconciler.service.ts`.

## Verification Tasks
- [ ] Verify "Genesis" scan: Delete `.loro` file, restart, and ensure CRDT matches disk.
- [ ] Verify "Echo Suppression": Perform 10 rapid edits and ensure no sync loops.
- [ ] Verify "Collision Suffix": Simulate two peers creating the same filename concurrently.
- [ ] Verify "Ghost Adoption": Manually add a file to the vault while the plugin is off and check sync.
