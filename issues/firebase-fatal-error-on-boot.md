## Problem

The Obsidian P2P plugin fails to boot with a `FIREBASE FATAL ERROR: Cannot parse Firebase url` when WebRTC sync is enabled but Firebase is not properly configured. This crash occurs even if the user has not intentionally enabled Firebase (e.g., they have `mailboxBackend: 'none'`), because the WebRTC adapter defaults to the `@trystero-p2p/firebase` strategy.

### Symptoms
- Plugin fails to initialize during Obsidian startup.
- Error message: `FIREBASE FATAL ERROR: Cannot parse Firebase url`.
- Log entry: `[Bootstrapper] Critical Boot Failure`.
- Other sync methods (Local, MQTT) are blocked from starting.

## Root Cause Analysis

1.  **Fragile Default State**: `enableWebRtcSync` is `true` by default in `DEFAULT_SETTINGS`.
2.  **Hardcoded Transport Strategy**: The `webrtc` adapter is hardcoded to use `@trystero-p2p/firebase` in `P2PBootstrapper`.
3.  **Lack of Connection Isolation**: The `boot()` sequence in `P2PBootstrapper` awaits adapter connections sequentially. If one throws, the entire boot process is aborted.
4.  **Firebase URL Parsing**: The Firebase SDK (used by Trystero) throws a fatal error if the configuration is invalid. The default fallback `appId` used is `obsidian-p2p-sync`.

## TDD Fix Plan

1.  **RED**: Write a test in `tests/bootstrapper.test.ts` that mocks a failing `webrtc` adapter (throwing an error during `connect`) and verifies that the plugin still reaches the `READY` state.
    **GREEN**: Wrap adapter `connect()` calls in `P2PBootstrapper.boot()` with `try-catch` blocks. Log the error but do not re-throw.

2.  **RED**: Verify that `DEFAULT_SETTINGS` has `enableWebRtcSync` set to `true`.
    **GREEN**: Change `enableWebRtcSync` to `false` in `src/settings-types.ts`.

3.  **RED**: Write a test showing that `TrysteroAdapter` ignores user-provided `firebaseProjectId` when connecting.
    **GREEN**: Update `TrysteroAdapter.connect()` to use `settings.firebaseProjectId` as the `appId` if provided.

## Acceptance Criteria

- [ ] Plugin boots successfully even if Firebase/WebRTC signaling fails.
- [ ] `enableWebRtcSync` is `false` by default for new installations.
- [ ] `TrysteroAdapter` respects user-provided Firebase credentials.
- [ ] All new tests pass.
- [ ] Existing tests still pass.
