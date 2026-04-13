# Future Optimizations

Tracked improvements for the P2P sync engine. These are not blockers for the current architecture but should be revisited as the system scales.

---

## 1. Chunked Manifest Exchange

**Status**: Deferred  
**Priority**: Medium  
**Trigger**: Vaults exceeding ~5,000 notes  

### Problem

The `n-manifest` message sent during peer handshake contains `{ nodeId, hash, frontiers }` for every note in the vault. At ~174 bytes per entry, a 5,000-note vault produces an ~850 KB payload — acceptable over WebRTC data channels but potentially problematic for:

- Very large vaults (10K+ notes → 1.7 MB+).
- Low-bandwidth connections (mobile tethering, satellite).
- WebRTC message size limits on some browsers (~256 KB per message in older implementations).

### Proposed Solution

Split the manifest into fixed-size chunks (e.g., 200 entries per chunk) and send them as sequential `n-manifest-chunk` messages with an index and total count:

```typescript
interface ManifestChunk {
  index: number;       // 0-based chunk index
  total: number;       // total number of chunks
  entries: Array<{
    nodeId: string;
    hash: string;
    frontiers: number[];  // JSON-safe encoded frontiers
  }>;
}
```

The receiver accumulates chunks and begins diffing as each chunk arrives (streaming diff), rather than waiting for the full manifest.

### Alternative: Bloom Filter Pre-Pass

Instead of sending the full manifest, send a Bloom filter of all nodeIds first. The receiver identifies which nodeIds it doesn't recognize, and requests only the metadata for those specific nodes. This reduces bandwidth for vaults where peers are mostly in sync.

---
