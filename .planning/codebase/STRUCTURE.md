# Directory Structure

## Overview
```text
.
├── docs/               # Technical design and documentation
├── src/
│   ├── adapters/       # Implementation of external interfaces
│   │   ├── network/    # P2P transport implementations (Trystero, MQTT)
│   │   ├── obsidian/   # Obsidian-specific integrations
│   │   └── storage/    # Persistence implementations (IndexedDB)
│   ├── core/           # Business logic and coordination
│   │   ├── engine/     # Core services (NetworkManager, SyncOrchestrator)
│   │   ├── interfaces/ # Shared types and interface definitions
│   │   └── reconciler/ # Conflict resolution and sync logic
│   ├── ui/             # Svelte components for views and settings
│   ├── utils/          # Shared helper functions
│   ├── main.ts         # Plugin entry point
│   └── bootstrapper.ts # Initialization sequence logic
├── tests/              # Jest test suites
└── esbuild.config.mjs  # Build configuration
```

## Key Locations
- **Sync Orchestration**: `src/core/engine/sync-orchestrator.ts` (Note: verify if it's there or in reconciler)
- **CRDT Logic**: `src/core/engine/loro.service.ts`
- **Network Management**: `src/core/engine/network-manager.service.ts`
- **Settings UI**: `src/settings.ts` and `src/ui/`
- **Plugin Entry**: `src/main.ts`

---
*Last updated: 2026-05-01*
