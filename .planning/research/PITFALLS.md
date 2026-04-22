# P2P Connectivity Pitfalls & Research

## LAN Connectivity Issues
- **Multicast Isolation**: Many modern routers/access-points block UDP multicast by default to reduce network noise. This breaks the `LANDiscoveryService`.
- **Electron/Obsidian Sandbox**: While Obsidian has access to Node.js APIs, the networking environment can be finicky. UDP sockets might need specific permissions or behave differently on Windows vs Mac.
- **Firewall Blocking**: Windows Defender and macOS Firewall often block incoming connections to non-standard ports (8080 for Signaling, 41238 for Discovery).

## WebRTC Handshake Failures
- **ICE Candidate Stalling**: If peers are on different subnets or if a VPN is active, the gathered ICE candidates might be unreachable.
- **Signaling Race Conditions**: Trystero might attempt to establish a connection before the signaling channel (WebSocket/MQTT) is fully stable.
- **Self-Connection Loopback**: Peers might try to connect to themselves if identity filters are not robust.

## Reconnection & Stability
- **Missing Backoff**: Constant reconnection attempts can overwhelm the signaling server or cause "flapping" connections.
- **State Deadlocks**: If the signaling socket closes but the WebRTC peer remains in a "connecting" state, it can block new attempts.
