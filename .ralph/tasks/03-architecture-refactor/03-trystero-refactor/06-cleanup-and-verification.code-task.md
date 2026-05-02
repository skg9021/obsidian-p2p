---
status: pending
created: 2026-05-02
started: null
completed: null
---
# Task: Verification and Clean-Cut Cleanup

## Description
Finalize the architectural transition by deleting legacy provider code and updating the main application entry point to use the new `NetworkManager` pipeline exclusively.

## Technical Requirements
- Delete `src/network/loro-trystero-provider.ts` (legacy provider).
- Delete any legacy strategy-specific files that are no longer needed (e.g., `mqtt-strategy.ts`, `local-strategy.ts` if they were part of the old provider).
- Update `src/bootstrapper.ts` to initialize `NetworkManager`, register the new `TrysteroAdapter` instances, and link them to `SyncOrchestrator`.
- Remove any remaining references to the old `LoroTrysteroProvider` throughout the codebase.

## Acceptance Criteria
- [ ] Legacy files `loro-trystero-provider.ts`, `mqtt-strategy.ts`, and `local-strategy.ts` are removed.
- [ ] `Bootstrapper` correctly injects dependencies for the new architecture.
- [ ] The full `npm test` suite passes.
- [ ] WebRTC syncing works flawlessly end-to-end in a real Obsidian environment (manual verification).
- [ ] `npm test` passes for the affected module.

## Metadata
- **Milestone**: 3
- **Phase**: 3
- **Complexity**: Medium
