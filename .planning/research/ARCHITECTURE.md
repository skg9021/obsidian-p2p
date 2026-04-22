# System Architecture: Obsidian P2P

## Layered Design
1. **Application Layer (Obsidian)**: The UI, Settings, and file system interactions.
2. **Orchestration Layer (`SyncOrchestrator`)**: Glues networking, CRDT, and vault events together.
3. **CRDT Layer (`LoroService`)**: The source of truth for the vault state.
4. **Networking Layer (`ProviderManager`)**: Manages different connection strategies (Trystero, MQTT).
5. **Storage Layer (`NoteBlobService`)**: Handles binary data persistence in IndexedDB.

## Network Topology
- **Hybrid Mesh**: Peers connect via LAN when available, falling back to MQTT for global signaling.
- **Signaling Relay**: A local WebSocket server (`LocalServerService`) acts as a pub/sub relay for LAN WebRTC signals.
- **Direct Data Transfer**: Once signaled, peers communicate directly over WebRTC DataChannels.
