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
  filename: string;   // e.g., "Daily Note.md"
  type: "file" | "folder";
  hash?: string;      // SHA-256 of the content (for files)
  peer_id: string;    // Loro PeerID of the node creator
  lamport: number;    // Logical clock tick for deterministic sorting
}
```

### 3. `presenceMap` (LoroMap)
Tracks peer identities and connection states.

**Key**: `PeerID.toString()` (e.g. `doc.peerIdStr`)
**Value Schema**:
```typescript
{
  name: string;       // Human-readable Device Name
  color?: string;     // UI accent color
  ip?: string;        // Local IP
  isHost?: boolean;
  port?: number;
}
```

---

## Sync State Machine

The system operates in two distinct modes:

### Mode 1: Catch-Up (Frontier Exchange)
1. **Trigger**: Peer Join / Reconnect.
2. **Handshake**:
   - Exchange `Frontier` (Version Vector).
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
