# Testing Guide: Obsidian P2P Sync

This document describes the testing strategy and commands for the P2P Sync plugin.

## Test Framework
We use **Jest** for unit and integration testing.

## Running Tests

### Run all tests
```bash
npm test
```

### Run a specific test file
```bash
npx jest tests/bootstrapper.test.ts
```

### Watch mode
```bash
npx jest --watch
```

## Test Structure

- **Unit Tests**: Located in `tests/` and alongside source files. Focus on individual services like `LoroService` or `SecurityService`.
- **Integration Tests**: Focus on the interaction between multiple services (e.g., `bootstrapper.test.ts`).
- **Mocks**: We use `fake-indexeddb` for database tests and mock network adapters to avoid actual P2P traffic during tests.

## Continuous Integration
Tests are run automatically on every pull request via GitHub Actions.

## Writing New Tests
- **TDD Preferred**: We encourage building features using a Red-Green-Refactor loop.
- **Async Safety**: Use `await` for all service calls and ensure proper cleanup (e.g., `await bootstrapper.destroy()`) to avoid leaking timers or open handles.
- **Loro State**: When testing sync logic, verify both the CRDT state (via `dumpTree()`) and the resulting file system state.
