# Archived Live Layer (R3 Reference)

This directory holds the legacy P2P/live-layer transport, LAN discovery, presence, chunked file transfer, live cursor extension, and room/network status UI code moved out of `src/` and `tests/` during the Serverless Sync R1 cutover (`0.2.0`).

## Why It Is Here
- Release R1 focuses strictly on durable, leaderless S3-compatible bucket sync and conflict-free merges.
- Live device-to-device transport, presence, cursors, and P2P attachment transfer are deferred to R3, where this code serves as reference material.

## Build, Lint, and Test Exclusion
- `tsconfig.json` only includes `src/**/*.ts` and `src/**/*.svelte` (this directory is not compiled).
- `.eslintrc.cjs` ignores `archive/**`.
- `jest.config.js` ignores `/archive/`.
- `esbuild.config.mjs` bundles only from `src/main.ts` and never imports anything under `archive/`.
