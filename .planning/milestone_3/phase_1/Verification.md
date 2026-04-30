### Core Architecture: "Pure Structural Root + Manifest Handshake"
The primary advancement is the implementation of a more robust, decoupled synchronization architecture. This separates high-frequency content changes from the global vault structure.

Manifest Handshake (Stage 1): Peers now exchange lightweight "Note Manifests" containing content hashes and Loro frontiers. This allows for fast divergence detection without transferring entire documents.
Version Vector (VV) Delta Sync (Stage 2): When divergence is detected, peers exchange Loro Version Vectors to request only the missing operations (deltas), significantly reducing network traffic compared to full snapshots.
Bidirectional Synchronization: The SyncOrchestrator was refactored to support pull-based recovery and push-based updates, ensuring that offline edits are never overwritten and that peers converge deterministically.
Shadow Node Guard: A critical safety mechanism in VaultReconciler that prevents writing empty files to disk if the metadata expects content but the CRDT has not yet synced.

### Lifecycle and Stability Hardening
Significant effort was put into making the plugin stable within the Obsidian environment and preventing common runtime issues.

Robust Teardown (IDestroyable): Implemented a system-wide teardown protocol. All core services (Network, Storage, Reconciler, Orchestrator) now implement destroy() to exhaustively clean up event listeners and timers, preventing memory leaks and "zombie" listeners when the plugin is reloaded.
Phased Bootstrapping: The P2PBootstrapper now follows a strict, non-racing initialization sequence:
Hydration: Loading IndexedDB and local state.
WASM Runtime: Initializing the Loro engine.
Reconciliation: Auditing the local disk against the CRDT registry.
Network: Only enabling P2P strategies once the local state is stable.
IndexedDB Initialization Handshake: Hardened IndexedDBBlobStorage with a promise-based handshake that ensures all database operations safely await initialization, eliminating "Storage not initialized" race conditions.

### Conflict Resolution & Reconciliation
The reconciliation logic was refined to handle complex edge cases deterministically.

Deterministic Tie-Breaking: ConflictResolver now uses Lamport timestamps and PeerIDs to resolve name collisions consistently across all peers.
Folder Evacuation: Colliding folders are now merged (children moved to a single winner) rather than creating duplicates.
Hash-Based Deduplication: Files with identical content but different NodeIDs are silently merged to clean up the vault structure.
Conflict Renaming: When contents actually differ, files are renamed with a (Conflict - PeerID) suffix to preserve data and alert the user.
Ghost File Adoption: Improved the "Genesis Scan" logic to correctly adopt existing disk files into the P2P network on first boot or when new files are added manually.

### Network & Performance Improvements
Priority Lane Broadcast: The plugin now broadcasts a manifest update immediately when the active note changes (active-leaf-change), ensuring that peers stay in sync with the user's current work.
Lazy Garbage Collection: Added a background process to purge unreferenced binary blobs from IndexedDB storage once the system state is stable.
Loro Identity Management: Introduced LoroIdentityManager to manage peer identities and ensure consistent mapping between Loro PeerIDs and network identities.

### UI & Design
Obsidian Harmony Theme: Centralized the UI design system into design-tokens.css, providing a cohesive set of p2p-* variables for light and dark modes that feel native to Obsidian.
System State Tracking: Introduced a SystemStateTracker that allows UI components to react to the initialization progress (e.g., showing a "Reconciling..." status).

### Testing & Verification
New comprehensive test suites were added to prevent regressions:

tests/bidirectional-sync.test.ts: Verifies the multi-stage handshake and VV exchange.
tests/vault-reconciler.test.ts: Validates the "Shadow Node Guard" and disk propagation logic.
tests/repro-regression.test.ts: Specifically targets the scenario where offline edits were previously being overwritten.