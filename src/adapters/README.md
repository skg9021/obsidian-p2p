# Adapters

## Overview
Infrastructure and platform adapter implementations bridging core sync domain ports (`INetworkAdapter`, `MailboxBackend`, `ISyncableDocument`, `IFileSystem`, `IVaultWatcher`, `IDocStorage`, `IMetadataStorage`, `IMappingStorage`) to WebRTC/LAN/mailbox transports, the Obsidian Vault/Loro CRDT layer, and IndexedDB/S3 storage backends.

## Subdirectories & Boundaries
- [Network](./network/README.md) - P2P transport, signaling, LAN UDP discovery/host election, local WebSocket signaling server, and Firebase/Redis mailbox sync adapters.
- [Obsidian](./obsidian/README.md) - Obsidian Vault filesystem, echo-suppressing vault event watcher, and Loro CRDT syncable document adapters.
- [Storage](./storage/README.md) - Local IndexedDB v4 persistence, S3 snapshot and CAS asset sync, and P2P-to-S3 fallback grace-period tracking.
