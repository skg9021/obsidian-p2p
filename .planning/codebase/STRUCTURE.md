# Directory Structure

## Overview
```text
.
├── docs/               # Technical design and documentation
├── src/
│   ├── services/       # Core business logic and providers
│   │   ├── backends/   # Firebase/Upstash implementations
│   │   ├── loro/       # CRDT and conflict resolution logic
│   │   ├── storage/    # IndexedDB and local persistence
│   │   ├── strategies/ # Network strategy implementations
│   │   └── transfer/   # File transfer and reconciliation
│   ├── ui/             # Svelte components for views and settings
│   ├── utils/          # Shared helper functions
│   ├── main.ts         # Plugin entry point
│   └── bootstrapper.ts # Initialization sequence logic
├── tests/              # Jest test suites
└── esbuild.config.mjs  # Build configuration
```

## Key Locations
- **Sync Orchestration**: `src/services/sync-orchestrator.ts`
- **CRDT Logic**: `src/services/loro/`
- **Network Providers**: `src/services/provider-manager.service.ts`
- **Settings UI**: `src/settings.ts` and `src/ui/`
- **Plugin Entry**: `src/main.ts`

---
*Last updated: 2026-04-22*
