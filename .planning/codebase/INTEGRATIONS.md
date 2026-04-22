# External Integrations

## Networking & Signaling
- **WebRTC (via Trystero)**: Primary data plane for direct peer-to-peer communication.
- **MQTT**: Used as a secondary discovery/signaling layer, especially for internet-based connections where LAN discovery fails.
- **LAN Discovery**: MDNS/UDP-based local network peer discovery.

## Storage & Persistence
- **S3-Compatible Storage**: (Optional) Used for durable snapshots and binary asset storage. Supports Backblaze B2, AWS S3, MinIO, etc.
- **Firebase Realtime Database**: (Optional) Mailbox backend for offline catch-up sync.
- **Upstash Redis**: (Optional) Alternative mailbox backend for offline catch-up sync.
- **IndexedDB**: Local persistence for Loro CRDT blobs and sync metadata.

## Obsidian API
- **Vault API**: Interacting with the local file system.
- **Workspace API**: Managing plugin views (e.g., Sync Dashboard).
- **MetadataCache**: Efficiently tracking file changes and hashes.

---
*Last updated: 2026-04-22*
