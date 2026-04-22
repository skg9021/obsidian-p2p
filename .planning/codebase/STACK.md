# Technology Stack

| Component | Technology | Version | Rationale |
|-----------|------------|---------|-----------|
| **Language** | TypeScript | ^5.9.3 | Type safety and modern JS features. |
| **Framework (UI)** | Svelte | ^4.2.19 | Lightweight and efficient for Obsidian views. |
| **Runtime** | Obsidian / Electron / Node.js | >=24.0.0 | Host environment for the plugin. |
| **CRDT Engine** | loro-crdt | ^1.4.3 | High-performance CRDT for decentralized state. |
| **P2P Networking** | trystero | ^0.22.0 | Simplifies WebRTC P2P discovery and signaling. |
| **Discovery/Relay**| mqtt | ^5.15.0 | Reliable signaling layer for internet-based sync. |
| **Cloud Storage** | @aws-sdk/client-s3 | ^3.1009.0 | S3-compatible snapshot and binary storage. |
| **Logging** | pino | ^10.3.1 | Structured, performant logging. |
| **Build Tool** | esbuild | 0.17.3 | Extremely fast bundling for Obsidian plugins. |

## Build & Development
- **Bundler**: `esbuild.config.mjs` handles Svelte pre-processing and bundling.
- **Transpiler**: `tsc` (TypeScript) for type checking.
- **Linting**: ESLint with `@typescript-eslint`.
- **Testing**: Jest with `ts-jest`.

---
*Last updated: 2026-04-22*
