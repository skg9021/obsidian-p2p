# Configuration Guide: Obsidian P2P Sync

This guide explains all available settings and how to configure the plugin for optimal performance.

## Core Settings

### Device Name
A unique identifier for this device in the P2P network. It defaults to `Obsidian-Device-[Hash]` but can be customized. This name is visible to other peers in the sync dashboard.

### Secret Key
**Crucial:** This is the master encryption and discovery key. All devices you wish to sync MUST use the exact same Secret Key. This key is used to derive:
- P2P Room IDs
- Encryption keys for data in transit
- Discovery topics for MQTT

## Network Modes

### Enable Local Network Sync
Uses WebRTC to find and sync with devices on the same Wi-Fi.
- **Protocol**: Trystero over WebRTC.
- **Fallback**: If WebRTC fails, the plugin can act as a local WebSocket server (Desktop only).

### Force Server Mode
(Desktop Only) Force this device to become the primary host for the local network. Useful if auto-election is unreliable on your network.

### Enable MQTT Discovery
Facilitates syncing over the internet.
- **How it works**: Uses a public or private MQTT broker to exchange signaling data for WebRTC. No CRDT data is permanently stored on the broker.
- **Broker**: Defaults to a public broker, but can be customized in advanced settings.

## Mailbox Backends (Offline Catch-up)

The Mailbox Backend allows devices to sync even if they aren't online at the same time.

### Firebase [VERIFY]
- **Type**: Realtime Database.
- **Usage**: Stores small binary chunks of Loro deltas.
- **Setup**: Requires a Firebase project with Anonymous Authentication enabled.

### Upstash Redis [VERIFY]
- **Type**: Serverless Redis.
- **Usage**: Fast, global storage for catch-up deltas.
- **Setup**: Requires a REST URL and Token from Upstash.

## Storage & Backup

### Enable S3 Sync [VERIFY]
Syncs full-state snapshots and binary assets to an S3-compatible bucket.
- **Durable Backup**: Even if all P2P peers are lost, you can restore from S3.
- **Binary Assets**: Large files (images, PDFs) are offloaded to S3 to keep the P2P traffic lean.

### Snapshot Interval (Min)
How frequently the elected **Leader** uploads a full state snapshot to S3. Default is 60 minutes.

## Advanced

### Trash Retention (Days)
Number of days to keep files in the `.trash` before they are permanently deleted from the P2P registry.

### Debug Logging
Enables verbose logging to the console. Useful for troubleshooting connection issues.
