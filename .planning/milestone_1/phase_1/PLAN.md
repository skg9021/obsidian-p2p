# Phase 1: Diagnostic Visibility & Enhanced Logging

## Goal
Improve the observability of the P2P connection lifecycle to identify why LAN peers are failing to connect.

## Proposed Changes

### 1. Enhanced Logging Service
- **File**: `src/services/logger.service.ts`
- **Change**: Add support for structured logging and network packet tracing. Add log levels (INFO, DEBUG, ERROR, TRACE).

### 2. Signaling State Tracking
- **File**: `src/services/provider-manager.service.ts`
- **Change**: Implement a `SignalingState` machine to track the status of different providers (LAN, MQTT). Expose this state via events.

### 3. Provider Instrumentation
- **Files**: `src/services/trystero-local-strategy.ts`, `src/services/local-server.service.ts`, `src/services/lan-discovery.service.ts`
- **Change**: Add detailed TRACE logs for socket events, multicast packet receipt, and WebRTC handshake steps.

### 4. Basic Status UI
- **File**: `src/settings.ts`
- **Change**: Add a "Network Status" section to the settings tab to display the current signaling and peer discovery states.

## Verification Plan

### Automated Tests
- [ ] Run `npm run test` (if available) to ensure no regressions in core logic.

### Manual Verification
- [ ] Open Obsidian with the plugin enabled.
- [ ] Check the "Network Status" in settings to confirm it correctly reflects "Searching..." or "Server Running".
- [ ] Verify that TRACE logs appear in the console when "Debug Logs" are enabled.
