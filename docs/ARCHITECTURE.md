# Architecture: Obsidian P2P Sync

This document outlines the technical architecture of the Obsidian P2P Sync plugin.

## Overview

The plugin provides a decentralized, peer-to-peer synchronization engine for Obsidian vaults. It leverages CRDTs (Conflict-free Replicated Data Types) for state management and multiple network transports for connectivity.

## Core Components

### 1. Bootstrapper (`P2PBootstrapper`)
The central orchestrator that initializes all services in the correct sequence. It manages the lifecycle of the plugin from boot to shutdown.

### 2. CRDT Engine (`LoroService`)
Powered by [Loro](https://loro.dev), this service manages the underlying CRDT document. It handles:
- **Registry**: A shared map of all files and folders in the vault.
- **Note Docs**: Individual Loro documents for every markdown file.
- **Operations**: Local changes are applied to Loro, and remote changes are merged seamlessly.

### 3. Network Layer (`NetworkManager`)
A multi-adapter transport system that supports:
- **Local Adapter**: Uses WebRTC (via Trystero) and a fallback WebSocket server for LAN sync.
- **MQTT Adapter**: Facilitates discovery and signaling for internet-based sync.
- **Tryster Adapter**: High-level P2P abstraction for direct peer communication.

### 4. Sync Orchestration (`SyncOrchestrator`)
Manages the high-level synchronization logic, including:
- **Leader Election**: Ensures only one node performs heavy tasks like S3 snapshotting.
- **Handshake**: Initial state exchange between newly connected peers.
- **Reconciliation**: Matching local file system state with the CRDT registry.

### 5. Storage Adapters
- **DocRepository**: Manages the persistence of Loro documents in IndexedDB.
- **S3SyncService**: Handles uploading/downloading full-state snapshots to S3-compatible storage.

## Data Flow

1. **Local Edit**: User edits a note -> `LoroService` captures change -> `SyncOrchestrator` broadcasts delta to peers.
2. **Remote Edit**: Peer sends delta -> `NetworkManager` receives -> `LoroService` merges -> `DocRepository` persists -> File system updated.
3. **Discovery**: `MQTT` or `LAN Broadcast` finds peers -> `NetworkManager` establishes WebRTC link -> Handshake occurs.

## Security

- **End-to-End Encryption**: All data is encrypted using the shared **Secret Key** before leaving the device.
- **Identity Isolation**: Each vault instance has a unique stable ID to prevent cross-vault pollution.
