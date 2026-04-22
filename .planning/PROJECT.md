# Obsidian P2P Sync

## What This Is

A peer-to-peer synchronization plugin for Obsidian using Loro CRDTs. It enables real-time note syncing between devices without a central server, supporting both local network (LAN) and internet connections via MQTT signaling.

## Core Value

Seamless, reliable, and private local-first synchronization.

## Requirements

### Validated

- ✓ Loro CRDT integration for note merging — existing
- ✓ IndexedDB persistence for CRDT blobs — existing
- ✓ Trystero/WebRTC P2P transport — existing
- ✓ MQTT discovery layer — existing
- ✓ S3-compatible snapshot storage (optional) — existing
- ✓ Sync Dashboard for monitoring — existing

### Active

- [ ] Fix LAN peer connectivity (Signaling/WebRTC negotiation)
- [ ] Implement exponential backoff for connection retries
- [ ] Add manual "Find Server" option for LAN discovery
- [ ] Refactor MQTT to be signaling-only (data offloading)

### Out of Scope

- [Direct Bluetooth Sync] — Focus is on Wi-Fi/Internet for now.
- [Mobile App Port] — Focus is on the Obsidian Desktop/Mobile plugin environment.

## Context

Current testing is focused on **LAN connectivity**. Peers are failing to establish a connection, and it is unclear if the failure occurs during the signaling phase (UDP/MDNS discovery) or the WebRTC handshake. Technical debt includes a lack of exponential backoff for retries and an inefficient MQTT strategy that carries too much data.

## Constraints

- **Tech Stack**: TypeScript, Svelte, Loro-CRDT, Trystero, MQTT. — Established in existing codebase.
- **Environment**: Must run as an Obsidian plugin (Node.js/Electron/Web environment).
- **Security**: Relies on a shared secret key for encryption.

## Key Decisions

| Decision | Rationale | Outcome |
|----------|-----------|---------|
| Loro-CRDT | High performance and efficient binary updates. | ✓ Good |
| Trystero | Simplified WebRTC abstraction for P2P. | ✓ Good |
| MQTT Signaling | Enables internet discovery without a custom backend. | — Pending |

## Evolution

This document evolves at phase transitions and milestone boundaries.

**After each phase transition** (via `/gsd-transition`):
1. Requirements invalidated? → Move to Out of Scope with reason
2. Requirements validated? → Move to Validated with phase reference
3. New requirements emerged? → Add to Active
4. Decisions to log? → Add to Key Decisions
5. "What This Is" still accurate? → Update if drifted

**After each milestone** (via `/gsd-complete-milestone`):
1. Full review of all sections
2. Core Value check — still the right priority?
3. Audit Out of Scope — reasons still valid?
4. Update Context with current state

---
*Last updated: 2026-04-22 after initialization*
