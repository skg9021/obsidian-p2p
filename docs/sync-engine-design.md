# Loro Sync Engine Design Document

## Schema Definition

Inside the primary LoroDoc, we maintain two root containers:

### 1. `vault_structure` (LoroTree)
Tracks the hierarchy of files and folders. Each node in the tree represents a physical entity on disk.

### 2. `vault_registry` (LoroMap)
A flat mapping of `TreeID` (string) to metadata objects. This allows $O(1)$ metadata lookups without traversing the tree.

**Key**: `TreeID.toString()` (e.g. `"123@0"`)
**Value Schema**:
```typescript
{
    - `filename`: string (e.g., "Image.png")
    - `hash`: string (SHA-256 of content)
    - `type`: "file" | "folder"
    - `peer_id`: string (Creator ID)
    - `lamport`: number (Timestamp)
}
```

### 2. File Registry (The Byte Inventory)
A global `LoroMap` (Content-Addressable Storage).
- **Key**: `hash` (SHA-256)
- **Value**: 
    - `size`: number
    - `type`: string (ext)
    - *(Note: 'owners' array was removed to prevent CRDT bloat)*

### 3. Presence Map (The Mesh State)
A global `LoroMap`.
- **Key**: `PeerID_String`
- **Value**: `{ name: string, ip: string, isHost: boolean }`

---

## The Binary Discovery Protocol (Gossip)

Since we no longer store "owners" in the CRDT, peers discover binary content dynamically via a two-step WebRTC handshake:

1. **Probe (Broadcast)**: Peer A detects a missing hash in `vault_registry`. It broadcasts `f-probe(hash)` to the room.
2. **Response (Direct)**: Any peer that has the file on disk replies directly with `f-probe-res(hash)`.
3. **Transfer**: Peer A initiates a chunked stream (`f-req`) with the first responding peer.

### Flow: Binary Asset Journey
```mermaid
sequenceDiagram
    participant A as Peer A (Requester)
    participant B as Peer B (Owner)
    participant C as Loro CRDT

    Note over A,B: Connected via WebRTC
    C->>A: Update: New Node ID (Hash X)
    A->>A: Check Disk: Hash X missing
    A->>B: Trystero: f-probe(Hash X)
    B->>B: Check Disk: Found Hash X
    B-->>A: Trystero: f-probe-res(Hash X)
    A->>B: Trystero: f-req(Hash X)
    B-->>A: Trystero: f-data (Chunks 1..N)
    A->>A: Reassemble & Validate Hash
    A->>A: Query Loro: getPath(Node ID)
    A->>A: Write to Disk (Final Path)
```

---

## Sync State Machine

The system operates in two distinct modes:

### Mode 1: Catch-Up (Frontier Exchange)
1. **Trigger**: Peer Join / Reconnect.
2. **Handshake**:
   - Exchange `n-manifest`: A compact map of `nodeId -> NoteLocalMeta`.
   - **Performance Note**: The `NoteLocalMeta` includes a cached `versionVector`. This allows peers to compare states and identify missing deltas instantly without deserializing binary snapshots from disk.
   - `exportFrom(peer_frontier)` -> Send payload.
   - Target executes `doc.import(payload)`.
3. **Reconciliation**:
   - `dedupTree()`: Deterministic sorting and collision resolution.
   - `applyToDisk()`: Reflect changes to Obsidian.

### Mode 2: Live Stream (Delta Broadcasting)
1. **Trigger**: Local `doc.subscribe`.
2. **Push**:
   - `exportFrom(cached_peer_frontier)` -> Send micro-delta.
3. **Execution**:
   - `doc.import(delta)` (No dedup to preserve latency).

---

## Conflict Resolution Logic

### Deterministic Sorting (The "Winner" selection)
When two nodes compete for the same path (e.g., `folder/file.md`):
1. **Primary Sort**: Lowest `lamport` value wins (Oldest node).
2. **Secondary Sort**: Alphabetical `peer_id` wins.

### Resolution Actions
- **If hashes match**: The "Loser" node is deleted from `vault_structure` and its registry entry is purged (Silent Deduplication).
- **If hashes differ**: The "Loser" node's `filename` is updated in the registry to `Original (Conflict - PeerName@PeerID).ext`.

---

## Guardrails

- **Watcher Muting**: Set `isMuted = true` during `applyToDisk` to prevent Obsidian from re-broadcasting Loro's own changes.
- **Event Batching**: Use a 100ms debounce on Obsidian `create`/`rename`/`delete` events to commit multi-file moves as a single Loro transaction.
- **Exclusion List**:
  - `.obsidian/`
  - `.trash/`
  - `.DS_Store`
  - `.git/`
