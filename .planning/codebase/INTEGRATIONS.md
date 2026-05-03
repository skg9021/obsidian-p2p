# External Integrations

## Networking & Signaling
- **WebRTC (via Trystero)**: Primary data plane for direct peer-to-peer communication.
- **MQTT**: Used as a secondary discovery/signaling layer, especially for internet-based connections where LAN discovery fails.
- **LAN Discovery**: MDNS/UDP-based local network peer discovery.
- **SyncMessage Protocol**: A strongly-typed, binary-encoded (MessagePack) wire protocol that multiplexes all P2P operations (handshakes, updates, snapshots, presence) over a single transport channel (`sync`).
- **NetworkManager**: Aggregates multiple `INetworkAdapter`s. It ensures that protocol logic is transport-agnostic, allowing the system to broadcast over WebRTC, MQTT, and LAN simultaneously while treating them as a single logical network.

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
*Last updated: 2026-05-02*
