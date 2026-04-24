# Phase 5: Sync Reliability Fixes

## Goal
Fix the `TreeID not found` crash in debug logging and resolve the path collision bug that prevents re-added files from syncing.

## Proposed Changes

### 1. LoroCore Hardening
- **File**: `src/services/loro/loro-core.ts`
- **Change**: Skip `NONE` ID in `dumpTree` and guard `children()` calls.

### 2. VaultSync Logic Fix
- **File**: `src/services/loro/vault-sync.service.ts`
- **Change**: Reorder `processNode` to ignore deleted nodes before checking `seenPaths`.

### 3. Regression Testing
- **File**: `tests/loro-tree-sync.test.ts`
- **Change**: Add test case for delete/re-add cycle.

## Verification Plan

### Automated Tests
- `npx jest tests/loro-tree-sync.test.ts`

### Manual Verification
- Verify that re-adding a previously deleted file propagates to other peers without crashing the console.
