---
title: Hybrid Transport & S3 Durability Architecture
date: 2026-04-25
context: gsd-explore session — solving the "offline peer" and "catastrophic data loss" problems
type: architecture-seed
status: planned
---

# Hybrid Transport & S3 Durability

## The Core Problems

1. **The "Ships Passing in the Night" Problem (Hot Sync):** Pure WebRTC P2P requires peers to be online simultaneously. If Peer A edits and closes the app, and Peer B opens it later, sync fails until both are awake.
2. **The "Lost Device" Problem (Cold Durability):** If all devices are lost or destroyed, the P2P network is gone. The user needs a catastrophic backup mechanism that is zero-trust (bring-your-own-storage) and ensures data is readable even without the plugin or Obsidian.

---

## Architectural Solution: Hot & Cold Separation

The solution is to separate *Network Sync* (Hot) from *Catastrophic Backup* (Cold), utilizing the decoupled Layer Architecture (`INetworkAdapter` and `IDocStorage`).

### 1. The Hot Layer: Multiplexed Transport (WebRTC + Mailbox)

We will implement a `MultiplexAdapter` that implements `INetworkAdapter`. It broadcasts and receives `SyncMessage` packets over two transports simultaneously:

1. **`TrysteroAdapter` (WebRTC):**
   - **Role:** Real-time, low-latency collaboration.
   - **Benefit:** Zero server cost, local network discovery, instant keystroke sync during active pair-editing.

2. **`MailboxAdapter` (MQTT or Nostr):**
   - **Role:** Asynchronous Dead-Letter Queue.
   - **Benefit:** When Peer A broadcasts an update, it drops a copy in the Mailbox. When Peer B wakes up hours later, it pulls the missed CRDT blobs from the Mailbox and catches up instantly.
   - **Implementation:** The Mailbox server (e.g., an MQTT broker with retained messages, or a Nostr relay) does not need to understand CRDTs. It acts strictly as a dumb `Uint8Array` forwarder.

**Engine Isolation:** The core `SyncEngine` remains completely unaware of this complexity. It simply calls `adapter.send()` and receives events via `adapter.onMessage()`.

### 2. The Cold Layer: Bring-Your-Own S3 Backup

The Cold Layer is entirely separate from the network adapter. It is a periodic background service (`VaultBackupService`) that interfaces with `IDocStorage` and the user's configured S3 bucket (AWS, Cloudflare R2, Backblaze).

To solve both programmatic recovery and human readability, the S3 bucket is structured into two prefixes:

```text
s3://user-owned-bucket/
  ├── crdt/           (The Operational State)
  │   ├── root.bin
  │   └── note_abc.bin
  └── vault/          (The Human-Readable Export)
      ├── Folder/
      │   └── Note.md
      └── Canvas.canvas
```

**Backup Lifecycle (Triggered via cron or manual button):**
1. Read current LoroDocs from `IDocStorage`.
2. `doc.exportSnapshot()` → Upload binaries to `/crdt/`.
3. Extract text from CRDTs → Reconstruct paths → Upload standard files to `/vault/`.

**Recovery Lifecycle:**
1. **Human Readability:** The user can open their S3 console and read their markdown files natively from the `/vault/` prefix without Obsidian or the plugin.
2. **Device Restore:** User installs Obsidian on a new laptop, inputs S3 credentials into the plugin settings. The plugin downloads `/crdt/*.bin`, imports them into `IDocStorage`, and triggers the `VaultReconciler` to rebuild the physical vault.

---

## Implementation Roadmap (Milestone 8)

1. **Phase 1: S3 Adapter Base:** Implement the basic S3 client (AWS SDK for JS) and credential management in plugin settings.
2. **Phase 2: Cold Backup Cron:** Implement `VaultBackupService` to upload `/crdt/` binaries and `/vault/` markdown exports periodically.
3. **Phase 3: Mailbox Adapter:** Implement `MQTTAdapter` (or `NostrAdapter`) fulfilling the `INetworkAdapter` interface for persistent message storage.
4. **Phase 4: Multiplexer:** Create `MultiplexAdapter` to route messages through both Trystero and the Mailbox transparently.
5. **Phase 5: Disaster Recovery Flow:** Implement the "Restore from S3" initialization sequence in the `Bootstrapper`.
