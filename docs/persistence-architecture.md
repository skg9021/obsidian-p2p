# Persistence Architecture: Segregated Storage Layer

This document details the persistence layer used to maintain CRDT identity, sync state, and file system mappings across Obsidian restarts.

## Overview

The persistence layer is decoupled into three domain-driven interfaces to ensure high performance, scalability, and flexibility for future storage backends.

### Storage Backend
- **Implementation**: `IndexedDBStorageProvider`
- **Location**: Browser IndexedDB (`p2p-note-blobs` database)
- **Primary Reason**: Efficient handling of large binary blobs and fast indexing of sync metadata without blocking the main UI thread.

## Segregated Interfaces

### 1. `IDocStorage` (The Byte Store)
Deals exclusively with raw binary blobs representing Loro CRDT snapshots.
- **Store Name**: `snapshots`
- **Responsibility**: Storing the authoritative binary state of each note.
- **Optimization**: Supports `loadSubdocs()` for future block-level collaboration (e.g., Canvas files).

### 2. `IMetadataStorage` (The Handshake Index)
A lightning-fast index used for peer discovery and delta sync handshakes.
- **Store Name**: `metadata`
- **Payload**: `NoteLocalMeta` (hash, frontiers, versionVector, lastModified).
- **Optimization**: **Version Vector Caching**. By proactively caching the encoded `versionVector`, the system can perform sync handshakes in O(1) time without deserializing large binary CRDT blobs.

### 3. `IMappingStorage` (The Reconciler Map)
Connects Obsidian's file system paths to internal CRDT NodeIDs.
- **Store Name**: `mappings`
- **Responsibility**: Fast lookup of NodeIDs by path during file system events (create, rename, delete).
- **Isolation**: Allows the `VaultReconciler` to function without importing heavy CRDT logic.

## The DocRepository (RAM Cache)

The `DocRepository` acts as the centralized manager that bridges RAM (LRU Cache) and persistence.

- **Cache Strategy**: LRU (Least Recently Used) with a default size of 30 documents.
- **Write-Through**: When a document is modified, it is debounced and then flushed to BOTH `IDocStorage` (snapshot) and `IMetadataStorage` (sync metadata).

```mermaid
graph TD
    %% RAM Cache / Manager Layer
    DR[DocRepository]
    
    %% Interface Layer
    IDS(«interface»<br/>IDocStorage)
    IMS(«interface»<br/>IMetadataStorage)
    IMap(«interface»<br/>IMappingStorage)
    
    %% Concrete Implementation Layer
    IDB[IndexedDBStorageProvider]
    
    %% Relationships
    DR -->|Manages Bytes| IDS
    DR -->|Manages Sync Indexes| IMS
    
    VR[VaultReconciler] -->|Updates Paths| IMap
    
    IDS -.->|Implemented by| IDB
    IMS -.->|Implemented by| IDB
    IMap -.->|Implemented by| IDB
```

## Persistence Lifecycle

### 1. Re-hydration (Bootup)
On startup, the `IndexedDBStorageProvider` is initialized. `DocRepository` and `VaultReconciler` load their respective initial states from the metadata and mapping stores.

### 2. Active Debounce & Flush
Local updates trigger a 2-second debounced save.
- **Action**: `DocRepository` exports the CRDT snapshot and computes sync metadata (including the Version Vector).
- **Commit**: The snapshot is saved to `IDocStorage` and metadata to `IMetadataStorage`.

### 3. Handshake Efficiency
When a peer joins, `DocRepository.getVV(nodeId)` instantly retrieves the cached Version Vector from `IMetadataStorage`, enabling millisecond-latency handshakes even for vaults with thousands of notes.
