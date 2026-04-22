# Feature Roadmap: Connectivity Stability

## Phase 1: Core Diagnostics
- [ ] Add granular logging to `LANDiscoveryService`, `LocalServerService`, and `TrysteroLocalStrategy`.
- [ ] Implement a "Connectivity Status" UI to show active discovery and signaling states.

## Phase 2: LAN Robustness
- [ ] Implement manual "Connect to Server" via IP input.
- [ ] Add exponential backoff to Trystero reconnection logic.
- [ ] Fix race conditions in `ProviderManager` initialization sequence.

## Phase 3: Signaling Optimization
- [ ] Refactor MQTT to be strictly signaling-only.
- [ ] Implement "Hybrid Signaling": Use MQTT to share LAN IPs as a fallback for UDP discovery.
