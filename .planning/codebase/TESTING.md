# Testing Strategy

## Frameworks
- **Jest**: Primary testing framework.
- **ts-jest**: TypeScript support for Jest.

## Test Organization
- **Unit Tests**: Located in `tests/`, following the naming pattern `[service-name].test.ts`.
- **Mocks**: Located in `tests/__mocks__/`. Used extensively for:
    - Obsidian `App`, `Vault`, and `Events`.
    - Network providers (Trystero, MQTT).
    - Storage (IndexedDB).

## Core Test Suites
- **Sync Logic**: `tests/two-phase-sync.test.ts` and `tests/loro-tree-sync.test.ts` verify the correctness of the CRDT merging logic.
- **Infrastructure**: `tests/leader-election.service.test.ts` and `tests/provider-manager.test.ts` verify network orchestration.
- **Reconciliation**: `tests/note-reconciler.test.ts` ensures CRDT states are accurately reflected on the local disk.

## Execution
Run tests using:
```bash
npm test
```

---
*Last updated: 2026-04-22*
