# Tech Stack: Obsidian P2P Sync

## Core Components
- **Framework**: Obsidian Plugin API (TypeScript).
- **CRDT**: [Loro](https://loro.dev/) - High-performance CRDT for local-first software.
- **P2P Networking**: [Trystero](https://github.com/dmotz/trystero) - WebRTC abstraction with flexible signaling strategies.
- **Storage**: IndexedDB (via `idb` or native) for blobs, and Loro's binary snapshots for document state.
- **Signaling**:
  - **MQTT**: Global signaling (via public or private brokers).
  - **Custom WebSocket**: Local signaling server for LAN sync.
  - **UDP Multicast**: LAN peer discovery.

## Data Layer
- **Vault Structure**: Managed by a `LoroTree`.
- **Note Content**: Stored in `LoroText` (for Markdown) or as binary blobs (for attachments).
- **Reconciliation**: Event-driven engine that merges CRDT updates and reflects them to the Obsidian vault on disk.

## Discovery Layer
- **UDP Port**: 41238 (Multicast `224.0.0.114`).
- **Signaling Port**: Default 8080 (WebSocket).
