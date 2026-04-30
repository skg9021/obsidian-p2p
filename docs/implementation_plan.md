# Decouple Hash from Root LoroDoc — Implementation Plan

## Problem Statement

The root `LoroDoc` currently stores a `hash` field inside `vault_registry` for every file node. For markdown files, this hash is recomputed and written back to the registry every 5 seconds during active editing (`scheduleCheckpoint`). This causes:

1. **Root doc churn** — the root doc's version vector advances on every checkpoint, triggering unnecessary network syncs for structural data that hasn't actually changed.
2. **Complex reconciliation pipeline** — the `NoteReconciler` service, `n-sync-req`/`n-sync-res` messages, and the Phase 2 gate in `applyToDisk` all exist to manage hash divergence that the architecture created.
3. **Duplicate content risk** — when two peers make identical edits offline, frontiers diverge but content is the same. A CRDT merge produces duplicated text. The hash is the only cheap way to detect this and skip the merge.

## Goal

Make the root `LoroDoc` purely structural. It should **only** change when files are created, renamed, moved, or deleted — never because someone typed a character.

## Architecture After This Change

```
Root LoroDoc (vault-state.loro)
├── vault_structure (LoroTree)   — file/folder hierarchy
├── vault_registry (LoroMap)     — { filename, type, peer_id, lamport } (NO hash)
├── asset-registry (LoroMap)     — binary file CAS metadata (unchanged)
└── peer-metadata (LoroMap)      — presence (unchanged)

IndexedDB "p2p-note-blobs" (per note):
├── "snapshots" store             — nodeId → Uint8Array (LoroDoc snapshot)
└── "note-meta" store [NEW]       — nodeId → { hash, frontiers, lastModified }

Network Messages:
├── n-upd                         — live note deltas (unchanged)
├── n-manifest [NEW]              — exchanged on peer join for note divergence detection
├── n-sync-req                    — [DELETED]
├── n-sync-res                    — [DELETED]
└── (all other messages unchanged)
```

---

## User Review Required

> [!IMPORTANT]
> **Breaking change**: The `hash` field is removed from `vault_registry` in the root LoroDoc. Existing `.loro` snapshots from disk will still load (Loro ignores unknown fields on import), but the hash will be orphaned data inside the CRDT history. This is harmless but irreversible — once a peer runs the new code, its root doc will stop writing hashes. Mixed-version peers (old code + new code) will cause the old peer to see missing hashes and potentially trigger unnecessary reconciliation. **A coordinated upgrade of all peers is recommended.**

> [!NOTE]
> **`enableMdOffloading` setting — DECIDED**: The toggle is being **removed entirely**. Offloading is now always on. The non-offloaded code path (LoroText in tree node data) is architecturally incompatible with the pure structural root and will be deleted. See Component 11 below.

---

## Proposed Changes

Changes are grouped by component and ordered so that dependencies are implemented first.

---

### Component 1: IndexedDB Storage Layer (Foundation)

This component introduces a new IndexedDB object store for per-note metadata (hash, frontiers). This must be implemented first because all other components depend on it.

---

#### [MODIFY] [blob-storage.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/storage/blob-storage.ts)

Add methods for the new `note-meta` store to the `IBlobStorage` interface:

```typescript
/**
 * Retrieves local metadata for a note (hash, frontiers, lastModified).
 * @param nodeId - The Loro tree node ID string (e.g. "13070996900905256228:7").
 * @returns The metadata object, or undefined if not found.
 */
getNoteMeta(nodeId: string): Promise<NoteLocalMeta | undefined>;

/**
 * Stores or updates local metadata for a note.
 * @param nodeId - The Loro tree node ID string.
 * @param meta - The metadata to store.
 */
putNoteMeta(nodeId: string, meta: NoteLocalMeta): Promise<void>;

/**
 * Retrieves all note metadata entries.
 * Used to build the manifest during peer handshake.
 * @returns A Map of nodeId → NoteLocalMeta.
 */
getAllNoteMeta(): Promise<Map<string, NoteLocalMeta>>;

/**
 * Deletes note metadata for a specific node.
 * @param nodeId - The Loro tree node ID string.
 */
deleteNoteMeta(nodeId: string): Promise<void>;
```

Add the type definition at the top of the file:

```typescript
/**
 * Local-only metadata for a note stored in IndexedDB.
 * This data is NEVER placed in the root LoroDoc — it exists purely for
 * local divergence detection and manifest-based handshake.
 */
export interface NoteLocalMeta {
  /** SHA-256 hex string of the note's current getText() content. */
  hash: string;
  /** Binary-encoded Loro Frontiers of the note's LoroDoc. */
  frontiers: Uint8Array;
  /** Unix timestamp (ms) of the last modification. */
  lastModified: number;
}
```

**Best practice**: Define the interface in the same file as `IBlobStorage` to keep the storage contract self-contained. Import it from here in all consumers.

---

#### [MODIFY] [indexed-db.provider.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/storage/indexed-db.provider.ts)

1. **Bump the IndexedDB version from `1` to `2`** in the `indexedDB.open()` call.
2. In the `onupgradeneeded` handler, add a migration that creates the new `note-meta` object store if it doesn't exist:
   ```typescript
   if (!db.objectStoreNames.contains('note-meta')) {
     db.createObjectStore('note-meta');
   }
   ```
3. Implement all four new methods (`getNoteMeta`, `putNoteMeta`, `getAllNoteMeta`, `deleteNoteMeta`) following the exact same transaction pattern used by the existing `get`/`put`/`delete` methods.

**Best practice — `getAllNoteMeta` implementation**: Use a cursor to iterate, not `getAll()`, to avoid loading all values into memory at once if the store grows large. However, for vaults under 5,000 notes, `getAll()` is acceptable. Use `getAll()` for simplicity with a `// TODO: cursor for large vaults` comment.

**Best practice — JSDoc**: Every method must have JSDoc with `@param`, `@returns`, and `@throws` tags, matching the style of the existing methods in this file.

---

### Component 2: NoteBlobService (Metadata Tracking)

This component extends `NoteBlobService` to compute and persist per-note metadata (hash + frontiers) to IndexedDB whenever a note is saved.

---

#### [MODIFY] [note-blob.service.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/note-blob.service.ts)

**Change 1 — Extend `scheduleSave` to also persist metadata:**

After writing the snapshot to IndexedDB, compute the note's hash and frontiers and write them to the new `note-meta` store. Modify the debouncer callback inside `scheduleSave`:

```typescript
private scheduleSave(nodeId: string, doc: LoroDoc) {
  let debouncer = this.saveDebouncers.get(nodeId);
  if (!debouncer) {
    debouncer = debounce(async () => {
      await this.flushSnapshot(nodeId, doc);
      // Persist local metadata for manifest handshake
      await this.persistNoteMeta(nodeId, doc);
      this.saveDebouncers.delete(nodeId);
    }, 2000, true);
    this.saveDebouncers.set(nodeId, debouncer);
  }
  debouncer();
}
```

**Change 2 — Add `persistNoteMeta` private method:**

```typescript
/**
 * Computes and persists the local metadata (hash, frontiers) for a note.
 * This metadata is stored in IndexedDB only — never in the root LoroDoc.
 * It is used for:
 *   1. Local disk auditing (hash comparison).
 *   2. Manifest-based handshake on peer reconnect (frontiers comparison).
 *   3. Preventing destructive CRDT merges when content is identical (hash equality check).
 *
 * @param nodeId - The Loro tree node ID string.
 * @param doc - The note's LoroDoc instance.
 */
private async persistNoteMeta(nodeId: string, doc: LoroDoc): Promise<void> {
  try {
    const content = doc.getText('text').toString();
    const hashBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
    const hash = Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
    const frontiers = encodeFrontiers(doc.frontiers());
    await this.storage.putNoteMeta(nodeId, { hash, frontiers, lastModified: Date.now() });
  } catch (err) {
    logger.error(`[NoteBlob] Failed to persist note meta for ${nodeId}`, err);
  }
}
```

> [!TIP]
> **Hash the text content, not the snapshot binary.** Two LoroDoc snapshots with identical text but different operation histories will have different binary hashes. We want semantic equality (same text = same hash), not binary equality.

**Change 3 — Add `getNoteMeta` public method:**

```typescript
/**
 * Retrieves the local metadata for a note from IndexedDB.
 * @param nodeId - The Loro tree node ID string.
 * @returns The NoteLocalMeta, or undefined if not persisted yet.
 */
public async getNoteMeta(nodeId: string): Promise<NoteLocalMeta | undefined> {
  return this.storage.getNoteMeta(nodeId);
}
```

**Change 4 — Add `buildManifest` public method:**

```typescript
/**
 * Builds a compact manifest of all known notes for the handshake protocol.
 * Returns a Map of nodeId → { hash, frontiers } for all notes in IndexedDB.
 * This is the payload sent in the `n-manifest` message on peer join.
 *
 * @returns A Map of nodeId → NoteLocalMeta.
 */
public async buildManifest(): Promise<Map<string, NoteLocalMeta>> {
  return this.storage.getAllNoteMeta();
}
```

**Change 5 — Add `deleteNoteMeta` public method:**

```typescript
/**
 * Removes local metadata for a deleted note.
 * Called when a node is deleted from the Loro tree.
 * @param nodeId - The Loro tree node ID string.
 */
public async deleteNoteMeta(nodeId: string): Promise<void> {
  await this.storage.deleteNoteMeta(nodeId);
}
```

**Change 6 — Update the `INoteBlobService` interface** in [interfaces.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/interfaces.ts):

Add these methods to the interface:
```typescript
getNoteMeta(nodeId: string): Promise<NoteLocalMeta | undefined>;
buildManifest(): Promise<Map<string, NoteLocalMeta>>;
deleteNoteMeta(nodeId: string): Promise<void>;
```

Import `NoteLocalMeta` from `./storage/blob-storage`.

---

### Component 3: LoroProvider (Network Layer)

Add the `n-manifest` message and remove `n-sync-req` / `n-sync-res`.

---

#### [MODIFY] [provider.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/loro-trystero/provider.ts)

**Deletions (lines to remove):**

1. Remove the `sendNoteSyncReq` and `sendNoteSyncRes` fields (lines 62-65).
2. Remove the `onNoteSyncReqCallback` and `onNoteSyncResCallback` fields (lines 83-84).
3. Remove the `makeAction('n-sync-req')` and `makeAction('n-sync-res')` calls (lines 131-132) and their assignments (lines 144-145).
4. Remove the `getNoteSyncReq` listener (lines 317-320).
5. Remove the `getNoteSyncRes` listener (lines 326-330).
6. Remove the `requestNoteSync` method (lines 592-600).
7. Remove the `sendNoteSyncResponse` method (lines 605-608).

**Additions:**

1. Add new fields:
   ```typescript
   /** Trystero action to send note manifest on peer join. */
   private sendNoteManifest: any;
   /** Callback for when a remote manifest is received. */
   private onNoteManifestCallback: ((manifest: Map<string, { hash: string, frontiers: Uint8Array }>, peerId: string) => void) | null = null;
   ```

2. In `setupActions()`, add:
   ```typescript
   const [sendNoteManifest, getNoteManifest] = this.room.makeAction('n-manifest');
   this.sendNoteManifest = sendNoteManifest;

   /**
    * Action listener for note manifest exchange.
    * Received during peer join handshake. Contains a compact map of
    * nodeId → { hash, frontiers } for all notes the remote peer knows about.
    * Used to determine which notes need delta sync without touching the root doc.
    */
   getNoteManifest((payload: any, peerId: string) => {
     if (this.isDestroyed || !this.onNoteManifestCallback) return;
     // Reconstruct Map from JSON-safe transport format
     const manifest = new Map<string, { hash: string, frontiers: Uint8Array }>();
     for (const entry of payload.entries) {
       manifest.set(entry.nodeId, {
         hash: entry.hash,
         frontiers: new Uint8Array(entry.frontiers),
       });
     }
     this.onNoteManifestCallback(manifest, peerId);
   });
   ```

3. Add a public method to broadcast the manifest:
   ```typescript
   /**
    * Broadcasts the local note manifest to a specific peer or all peers.
    * The manifest contains { nodeId, hash, frontiers } for each note,
    * enabling the receiver to determine which notes need delta sync.
    *
    * @param manifest - Map of nodeId to { hash, frontiers }.
    * @param targetPeerId - Optional. If provided, sends only to this peer.
    */
   public broadcastNoteManifest(
     manifest: Map<string, { hash: string, frontiers: Uint8Array }>,
     targetPeerId?: string
   ) {
     if (this.isDestroyed) return;
     // Convert to JSON-safe format (Map and Uint8Array are not JSON-serializable)
     const entries = Array.from(manifest.entries()).map(([nodeId, meta]) => ({
       nodeId,
       hash: meta.hash,
       frontiers: Array.from(meta.frontiers),
     }));
     const payload = { entries };
     if (targetPeerId) {
       this.sendNoteManifest(payload, targetPeerId);
     } else {
       this.sendNoteManifest(payload);
     }
   }
   ```

4. Add a setter for the manifest callback:
   ```typescript
   /**
    * Registers a callback for incoming note manifests from remote peers.
    * @param cb - Callback receiving the parsed manifest and the sender's peerId.
    */
   public setNoteManifestCallback(
     cb: (manifest: Map<string, { hash: string, frontiers: Uint8Array }>, peerId: string) => void
   ) {
     this.onNoteManifestCallback = cb;
   }
   ```

5. Update `setNoteSyncCallbacks` to remove the `onSyncReq` and `onSyncRes` parameters:
   ```typescript
   /**
    * Sets up callbacks for sub-document (note) live updates.
    * @param onUpdate - Called when a remote peer sends an incremental note delta.
    */
   public setNoteSyncCallbacks(
     onUpdate: (nodeId: string, update: Uint8Array) => void
   ) {
     this.onNoteUpdateCallback = onUpdate;
   }
   ```

---

### Component 4: SyncOrchestrator & ProviderManager (Glue Layer)

Wire up the manifest exchange and remove reconciliation event listeners.

---

#### [MODIFY] [provider-manager.service.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/provider-manager.service.ts)

1. **Simplify `setupNoteSyncCallbacks`** (line 80-94): Remove the `onSyncReq` and `onSyncRes` callbacks. Only pass `onUpdate`:
   ```typescript
   private setupNoteSyncCallbacks(strategy: ConnectionStrategy) {
     if (strategy.provider && typeof strategy.provider.setNoteSyncCallbacks === 'function') {
       strategy.provider.setNoteSyncCallbacks(
         (nodeId: string, update: Uint8Array) => {
           this.events.trigger('note:remote-update', nodeId, update);
         }
       );
     }
   }
   ```

2. **Add `broadcastNoteManifest` method**:
   ```typescript
   /**
    * Broadcasts the local note manifest to all connected peers.
    * Called after the root doc handshake completes.
    * @param manifest - Map of nodeId → { hash, frontiers }.
    */
   public broadcastNoteManifest(manifest: Map<string, { hash: string, frontiers: Uint8Array }>) {
     this.strategies.forEach(strategy => {
       if (strategy.isConnected() && strategy.provider?.broadcastNoteManifest) {
         strategy.provider.broadcastNoteManifest(manifest);
       }
     });
   }
   ```

3. **Add manifest callback wiring** inside `setupNoteSyncCallbacks` (or a new dedicated method):
   ```typescript
   if (typeof strategy.provider.setNoteManifestCallback === 'function') {
     strategy.provider.setNoteManifestCallback(
       (manifest, peerId) => {
         this.events.trigger('note:manifest-received', manifest, peerId, strategy.id);
       }
     );
   }
   ```

---

#### [MODIFY] [sync-orchestrator.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/sync-orchestrator.ts)

**Deletions:**

1. Remove the `note:reconcile-request` listener (lines 39-49).
2. Remove the `note:reconcile-response` listener (lines 52-57).
3. Remove the `note:sync-request` listener (lines 74-97).

**Additions:**

1. Add a `note:manifest-received` listener that implements the manifest diff algorithm:

```typescript
/**
 * Handles a remote peer's note manifest.
 * For each note in the manifest:
 *   - If frontiers match → skip (already in sync).
 *   - If hash matches but frontiers differ → skip merge (identical content, different history).
 *   - If hash differs and frontiers differ → export missing delta and send via n-upd.
 *
 * @param manifest - Remote peer's Map of nodeId → { hash, frontiers }.
 * @param peerId - The Trystero peer ID of the sender.
 * @param strategyId - The connection strategy that received the manifest.
 */
this.events.on('note:manifest-received', async (
  manifest: Map<string, { hash: string, frontiers: Uint8Array }>,
  peerId: string,
  strategyId: string
) => {
  if (this.stateTracker.getState() < SystemState.READY) return;

  logger.info(`[SyncOrchestrator] Received note manifest from ${peerId} (${manifest.size} entries)`);

  for (const [nodeId, remoteMeta] of manifest) {
    try {
      const localMeta = await this.noteBlob.getNoteMeta(nodeId);

      // Case 1: We don't have this note at all → request full state
      if (!localMeta) {
        // We have no local data for this note. The remote peer's n-upd
        // broadcast during live editing will bring us up to date,
        // or we create an empty doc and let the delta fill it.
        const localDoc = await this.noteBlob.getDoc(nodeId);
        const localVV = localDoc.version();
        const loroWasm = await import('loro-crdt') as any;
        // Send our (empty) VV so remote can export everything
        const strategy = this.providerManager.getStrategy(strategyId as any);
        if (strategy?.provider) {
          strategy.provider.broadcastNoteUpdate(nodeId, localDoc.export({ mode: 'update' }));
        }
        continue;
      }

      // Case 2: Frontiers match → fully in sync, skip
      if (this.frontiersEqual(localMeta.frontiers, remoteMeta.frontiers)) {
        continue;
      }

      // Case 3: Hash matches but frontiers differ → identical content, skip merge
      if (localMeta.hash === remoteMeta.hash) {
        logger.debug(`[SyncOrchestrator] Note ${nodeId}: identical content (hash match), skipping CRDT merge`);
        continue;
      }

      // Case 4: Both differ → export delta and send
      logger.debug(`[SyncOrchestrator] Note ${nodeId}: diverged. Exporting delta for ${peerId}`);
      const localDoc = await this.noteBlob.getDoc(nodeId);
      const loroWasm = await import('loro-crdt') as any;
      const remoteFrontiers = decodeFrontiers(remoteMeta.frontiers);
      const remoteVV = localDoc.frontiersToVV(remoteFrontiers);
      const delta = localDoc.export({ mode: 'update', from: remoteVV });

      if (delta.byteLength > 0) {
        const strategy = this.providerManager.getStrategy(strategyId as any);
        if (strategy?.provider) {
          strategy.provider.broadcastNoteUpdate(nodeId, delta);
        }
      }
    } catch (e) {
      logger.error(`[SyncOrchestrator] Manifest diff failed for note ${nodeId}`, e);
    }
  }
});
```

2. Add the `frontiersEqual` helper:
```typescript
/**
 * Compares two encoded frontier byte arrays for equality.
 * @returns true if the frontiers represent the same CRDT state.
 */
private frontiersEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
```

3. Wire up the manifest broadcast after sync session completes. Add to `setupEventListeners`:
```typescript
// After a root doc sync completes, broadcast our note manifest
this.events.on('loro:sync-session-complete', async () => {
  if (this.stateTracker.getState() < SystemState.READY) return;
  const manifest = await this.noteBlob.buildManifest();
  // Convert NoteLocalMeta to the wire format
  const wireManifest = new Map<string, { hash: string, frontiers: Uint8Array }>();
  for (const [nodeId, meta] of manifest) {
    wireManifest.set(nodeId, { hash: meta.hash, frontiers: meta.frontiers });
  }
  this.providerManager.broadcastNoteManifest(wireManifest);
});
```

---

### Component 5: VaultSyncService (Remove Hash from Root Doc)

---

#### [MODIFY] [vault-sync.service.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/loro/vault-sync.service.ts)

**Deletions:**

1. **Delete `scheduleCheckpoint` method** (lines 371-393) entirely.
2. **Delete `checkpointTimers` field** (line 22).

**Changes:**

1. **`getOrCreateNode`** (line 309): Remove the `hash` parameter. The registry entry should NOT include hash:
   ```typescript
   // Before:
   this.core.vaultRegistry.set(nodeIdStr, {
     filename: name, type: ..., peer_id: ..., lamport: ..., hash: hash || ''
   });

   // After:
   this.core.vaultRegistry.set(nodeIdStr, {
     filename: name, type: ..., peer_id: ..., lamport: ...
   });
   ```
   Also remove the hash-update block at lines 342-351.

   Update the method signature:
   ```typescript
   /**
    * Retrieves an existing Loro node by vault path or creates a new one.
    * NOTE: This method no longer accepts a hash parameter. Content hashes
    * are managed locally in IndexedDB via NoteBlobService, not in the root LoroDoc.
    *
    * @param path - The vault-relative file path.
    * @param isFolderArg - Whether this path represents a folder.
    * @returns The LoroTreeNode, or undefined if the tree is not initialized.
    */
   public getOrCreateNode(path: string, isFolderArg: boolean): LoroTreeNode | undefined
   ```

2. **`handleLocalModify`** (line 269): Remove the call to `scheduleCheckpoint`:
   ```typescript
   // Before:
   this.scheduleCheckpoint(node, noteDoc);

   // After: (remove the line entirely — NoteBlobService.scheduleSave handles persistence)
   ```

3. **`applyToDisk`** (line 79): Change the markdown file handling to load content by `nodeId` instead of by hash:
   ```typescript
   // Before (line 132-141):
   if (this.settings.enableMdOffloading && isMd) {
     if (!hash) return;
     const snapshot = await this.noteBlob.getStoredSnapshot(hash);
     if (snapshot) { ... }
   }

   // After:
   if (this.settings.enableMdOffloading && isMd) {
     try {
       const noteDoc = await this.noteBlob.getDoc(nodeId);
       content = noteDoc.getText('text').toString();
     } catch (e) {
       logger.debug(`[VaultSync] Note doc not available for ${nodeId}. Skipping.`);
       return;
     }
   }
   ```

4. **`bootstrapGenesisVault`** (line 400): Remove hash computation. The call to `getOrCreateNode` no longer passes hash:
   ```typescript
   // Before (line 447):
   this.getOrCreateNode(file.path, isFolder, hash);

   // After:
   this.getOrCreateNode(file.path, isFolder);
   ```
   Remove the hash computation block (lines 437-445). However, for **binary files**, the hash is still needed for the `assetRegistry` — pass it via `FileTransferService.handleLocalFile` separately, not through `getOrCreateNode`.

5. **`auditDisk`** (line 467): Replace hash comparisons with direct content comparison:
   ```typescript
   // Before (lines 530-551): Compares registry hash vs disk hash

   // After: For .md files, compare note doc content against disk content
   if (path.endsWith('.md')) {
     const noteDoc = await this.noteBlob.getDoc(nodeId);
     const crdtContent = noteDoc.getText('text').toString();
     const diskContent = await this.app.vault.read(file);
     if (crdtContent !== diskContent) {
       logger.info(`[VaultSync] Content mismatch for "${path}". Updating note doc from disk.`);
       const text = noteDoc.getText('text');
       text.update(diskContent);
       noteDoc.commit();
     }
   }
   // For binary files, hash comparison can remain via FileTransferService
   ```

---

### Component 6: ConflictResolver (Adapt Hash Comparison)

---

#### [MODIFY] [conflict-resolver.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/loro/conflict-resolver.ts)

The "Silent Merge" logic at line 96 currently compares `winnerMeta.hash === loserMeta.hash`. Since hash is no longer in the registry, this needs to change.

**Option A (Recommended)**: For .md files, load both note docs and compare text content:
```typescript
// Replace lines 95-107:
if (!isFolder && loserMeta.type === 'file') {
  const isMd = (originalName || '').toLowerCase().endsWith('.md');

  if (isMd) {
    // For markdown: compare actual text content
    try {
      const winnerDoc = await this.noteBlob.getDoc(winnerId);
      const loserDoc = await this.noteBlob.getDoc(loserId);
      if (winnerDoc.getText('text').toString() === loserDoc.getText('text').toString()) {
        logger.info(`[ConflictResolver] Silent Merge: "${originalName}" (Identical Content)`);
        // ... delete loser node ...
        continue;
      }
    } catch (e) {
      logger.warn(`[ConflictResolver] Could not compare note content for "${originalName}"`);
    }
  } else {
    // For binary files: hash is still available in assetRegistry via FileTransferService
    // Skip silent merge for binaries — let conflict rename handle them
  }

  // Divergent content → rename
  // ... existing rename logic ...
}
```

**Inject `NoteBlobService` into `ConflictResolver`'s constructor:**
```typescript
constructor(
  private core: LoroCore,
  private settings: P2PSettings,
  private noteBlob: NoteBlobService  // NEW injection
) {}
```

---

### Component 7: Facade & Types (Cleanup)

---

#### [MODIFY] [p2p-types.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/p2p-types.ts)

1. **Remove `hash` from `RegistryMetadata`** (line 41):
   ```typescript
   // Before:
   export interface RegistryMetadata {
     filename: string;
     hash: string;           // DELETE THIS LINE
     type: 'file' | 'folder';
     peer_id: string;
     lamport: number;
   }

   // After:
   export interface RegistryMetadata {
     filename: string;
     type: 'file' | 'folder';
     peer_id: string;
     lamport: number;
   }
   ```

2. **Delete `NoteSyncRequestPayload`** (lines 52-55) — no longer used.

#### [MODIFY] [loro.service.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/loro.service.ts)

1. Update `getOrCreateNode` facade (line 236) to remove `hash` parameter:
   ```typescript
   getOrCreateNode(path: string, isFolder: boolean) {
     return this.sync.getOrCreateNode(path, isFolder);
   }
   ```

2. Update `getSyncMetrics` (line 326): Remove `m.hash` check — count all .md files under `vaultRegistry` as offloaded notes:
   ```typescript
   if ((m.filename || '').endsWith('.md')) {
     offloadedNotes++;
   }
   ```

#### [MODIFY] [interfaces.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/interfaces.ts)

1. Update `IVaultSyncService.getOrCreateNode` (line 99) — remove `hash` optional parameter:
   ```typescript
   getOrCreateNode(path: string, isFolder: boolean): LoroTreeNode | undefined;
   ```

---

### Component 8: Deletion Targets

These files/classes are **entirely deleted**:

#### [DELETE] [note-reconciliation-types.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/loro/note-reconciliation-types.ts)

The `NoteReconciliationRequest` interface is no longer used. Delete the entire file.

#### [DELETE] [note-reconciler.service.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/loro/note-reconciler.service.ts)

The entire `NoteReconciler` class is replaced by the manifest diff logic in `SyncOrchestrator`. Delete the entire file.

#### Cleanup references to deleted code:

1. **`loro.service.ts`**: Remove the `noteReconciler` constructor parameter and all references.
2. **`vault-sync.service.ts`**: Remove `noteReconciler` constructor parameter and the Phase 2 gate in `applyToDisk` (lines 80-90).
3. **`sync-orchestrator.ts`**: Remove `noteReconciler` constructor parameter.
4. **`dev-config.ts`**: Remove the `noteReconciliation` section (lines 12-17).
5. **`main.ts` (or bootstrapper)**: Remove `NoteReconciler` instantiation and injection.
6. **`tests/note-reconciler.test.ts`**: Delete the test file, or rewrite it to test the manifest diff logic.

---

### Component 9: LoroCore (dumpTree Cleanup)

---

#### [MODIFY] [loro-core.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/loro/loro-core.ts)

In `dumpTree()` (line 136), remove the hash display since it's no longer in the registry:

```typescript
// Before (line 146):
const hash = meta?.hash || '';
// ...
if (hash) line += ` [hash: ${hash.substring(0, 8)}]`;

// After: remove both lines
```

---

### Component 10: FileTransferService (Binary Hash Handling)

---

#### [MODIFY] [file-transfer.service.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/file-transfer.service.ts)

1. **`handleLocalFile`** (line 368): The call to `getOrCreateNode` with hash (line 381) must be changed. The node creation and the hash registration become two separate steps:
   ```typescript
   // Before:
   const node = this.loro.getOrCreateNode(file.path, false, hash);

   // After:
   const node = this.loro.getOrCreateNode(file.path, false);
   ```
   The `assetRegistry.set(hash, ...)` call on line 384 stays unchanged — binary hashes belong in `asset-registry`, not `vault_registry`.

---

### Component 11: Remove `enableMdOffloading` Toggle

**Decision**: Always offload. Remove the setting and all conditional branches.

---

#### [MODIFY] [settings-types.ts](file:///home/void/projects/obsidian_plugin_p2p/src/settings-types.ts)

1. **Delete `enableMdOffloading`** from `P2PSettings` interface (line 46).
2. **Delete `enableMdOffloading`** from `DEFAULT_SETTINGS` (line 96).

#### [MODIFY] [settings.ts](file:///home/void/projects/obsidian_plugin_p2p/src/settings.ts)

1. Delete the settings UI toggle for `enableMdOffloading` (lines 577-583).

#### [MODIFY] [vault-sync.service.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/loro/vault-sync.service.ts)

1. Remove all `if (this.settings.enableMdOffloading)` / `if (this.settings.enableMdOffloading && isMd)` guards (lines 132, 281, 356). The offloaded path becomes the **only** path for all .md files.
2. Delete the non-offloaded code branches (inline LoroText stored in tree node data).

#### [MODIFY] [file-transfer.service.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/file-transfer.service.ts)

1. Remove the `if (this.settings.enableMdOffloading && path.endsWith('.md'))` guard (line 305). This block handles note sync handshake for offloaded markdown — it now always applies.

---

### Component 12: "Adopt Frontiers" Optimization (Snapshot Reset)

When two peers have **identical content** (hash match) but **divergent CRDT histories** (frontier mismatch), the current implementation skips the merge entirely (Case 3 in `SyncOrchestrator`). This is safe but wasteful — every future reconnect triggers the same check, and the Loro DAG accumulates redundant parallel histories forever.

This component replaces that `continue` with a **canonical snapshot reset** that converges both peers to a single shared frontier.

---

#### The Race Condition Problem

There is a window between when the manifest is built and when the reset snapshot arrives:

```
Timeline:
T0: Peer A builds manifest (hash=H1, frontiers=F_A)
T1: Peer B receives manifest, detects hash match → decides to send reset
T2: Peer A types "!" → doc is now hash=H2, frontiers=F_A'
T3: Reset snapshot arrives at Peer A with content from T0 (hash=H1)
    ⚠ If Peer A blindly replaces, they LOSE the "!" edit
```

#### Race Condition Solutions

**Option 1: Hash Guard on Apply (Recommended)**

When the receiving peer gets the `n-reset` snapshot, it re-checks its **current** hash against the hash that was embedded in the reset message. If the hash has changed (i.e., the user edited the doc between T0 and T3), reject the reset and let the normal CRDT delta flow handle convergence on the next handshake.

```typescript
// Receiving peer logic for n-reset:
this.events.on('note:reset-received', async (nodeId, resetHash, snapshot) => {
  const currentMeta = await this.noteBlob.getNoteMeta(nodeId);
  
  // Guard: Has the doc changed since the manifest was built?
  if (!currentMeta || currentMeta.hash !== resetHash) {
    logger.debug(`[SyncOrchestrator] Rejecting reset for ${nodeId}: doc changed since manifest`);
    return; // Silently reject — next handshake will re-evaluate
  }
  
  // Safe to adopt: content hasn't changed, so replacing the doc is lossless
  const freshDoc = new LoroDoc();
  freshDoc.import(snapshot);
  await this.noteBlob.replaceDoc(nodeId, freshDoc);
});
```

> [!TIP]
> This is cheap (~1 hash comparison) and completely safe. The worst case is the reset is rejected and we fall back to Option A (do nothing) for this cycle. The next handshake will either re-trigger the reset or see that the docs have naturally diverged (Case 4) and use delta sync.

**Option 2: Epoch/Nonce Tagging**

Embed a monotonically-increasing epoch counter in the manifest. The reset carries the same epoch. If the receiver's current epoch has advanced (because a local edit bumped it), reject the reset.

This is functionally equivalent to Option 1 but requires additional bookkeeping. **Not recommended** unless we find hash re-computation too expensive (unlikely for text hashing).

**Option 3: Merge Instead of Replace**

Import the snapshot as an update rather than replacing the doc. This safely merges but **defeats the entire purpose** — the frontier won't converge because the import adds to the existing history rather than replacing it.

---

#### Implementation Details

> [!IMPORTANT]
> **Decision**: Use **Option 1 (Hash Guard on Apply)**. It is the simplest, safest, and requires no additional state management.

**Deterministic Leader Election**: To avoid both peers simultaneously sending resets to each other, we designate the peer with the **numerically lower `peer_id`** as the "reset sender". The other peer only receives.

---

#### [MODIFY] [provider.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/loro-trystero/provider.ts)

Add a new `n-reset` Trystero action:

```typescript
// New field:
/** Trystero action to send a canonical snapshot reset for frontier convergence. */
private sendNoteReset: any;
/** Callback for when a remote note reset is received. */
private onNoteResetCallback: ((nodeId: string, resetHash: string, snapshot: Uint8Array) => void) | null = null;

// In setupActions():
const [sendNoteReset, getNoteReset] = this.room.makeAction('n-reset');
this.sendNoteReset = sendNoteReset;

/**
 * Action listener for note snapshot reset.
 * Received when a peer determines content is identical but frontiers differ,
 * and wants to converge both peers to a single shared frontier.
 * The receiving peer must verify the hash guard before applying.
 */
getNoteReset((payload: any, peerId: string) => {
  if (this.isDestroyed || !this.onNoteResetCallback) return;
  this.onNoteResetCallback(
    payload.nodeId,
    payload.resetHash,
    new Uint8Array(payload.snapshot)
  );
});

// New public method:
/**
 * Sends a canonical snapshot reset for a specific note to a target peer.
 * Used to converge frontiers when content is identical but histories differ.
 *
 * @param nodeId - The Loro tree node ID of the note.
 * @param resetHash - The content hash at the time the reset was decided.
 * @param snapshot - The canonical LoroDoc snapshot bytes.
 * @param targetPeerId - The peer to send the reset to.
 */
public sendNoteResetTo(
  nodeId: string, resetHash: string, snapshot: Uint8Array, targetPeerId: string
) {
  if (this.isDestroyed) return;
  this.sendNoteReset({
    nodeId,
    resetHash,
    snapshot: Array.from(snapshot),
  }, targetPeerId);
}

// Setter:
public setNoteResetCallback(
  cb: (nodeId: string, resetHash: string, snapshot: Uint8Array) => void
) {
  this.onNoteResetCallback = cb;
}
```

---

#### [MODIFY] [provider-manager.service.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/provider-manager.service.ts)

Wire the reset callback through to the event bus:

```typescript
// In setupNoteSyncCallbacks or similar:
if (typeof strategy.provider.setNoteResetCallback === 'function') {
  strategy.provider.setNoteResetCallback(
    (nodeId, resetHash, snapshot) => {
      this.events.trigger('note:reset-received', nodeId, resetHash, snapshot);
    }
  );
}
```

---

#### [MODIFY] [sync-orchestrator.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/sync-orchestrator.ts)

**Change 1 — Update Case 3** in `note:manifest-received` to send the canonical reset:

```typescript
// Case 3: Hash matches but frontiers differ → Adopt Frontiers (Snapshot Reset)
if (localMeta.hash === remoteMeta.hash) {
  // Deterministic leader: lower peer_id sends the reset
  const localPeerId = this.loro.peerIdStr;
  if (localPeerId < peerId) {
    logger.info(`[SyncOrchestrator] Note ${nodeId}: hash match, sending canonical reset to ${peerId}`);
    const freshDoc = new LoroDoc();
    freshDoc.getText('text').update(
      (await this.noteBlob.getDoc(nodeId)).getText('text').toString()
    );
    freshDoc.commit();
    const snapshot = freshDoc.export({ mode: 'snapshot' });
    
    const strategy = this.providerManager.getStrategy(strategyId as any);
    if (strategy?.provider) {
      strategy.provider.sendNoteResetTo(nodeId, localMeta.hash, snapshot, peerId);
    }
  } else {
    logger.debug(`[SyncOrchestrator] Note ${nodeId}: hash match, waiting for reset from ${peerId} (lower peer_id)`);
  }
  continue;
}
```

**Change 2 — Add `note:reset-received` listener** in `setupEventListeners`:

```typescript
/**
 * Handles a canonical snapshot reset from a remote peer.
 * This converges frontiers when content was identical but CRDT histories diverged.
 * 
 * SAFETY: The hash guard ensures we only apply the reset if our content
 * hasn't changed since the manifest was built. If it has, the reset is
 * silently rejected and the next handshake will handle it via normal delta sync.
 */
this.events.on('note:reset-received', async (
  nodeId: string, resetHash: string, snapshot: Uint8Array
) => {
  if (this.stateTracker.getState() < SystemState.READY) return;

  try {
    const currentMeta = await this.noteBlob.getNoteMeta(nodeId);

    // Hash guard: reject if doc changed since manifest was built
    if (!currentMeta || currentMeta.hash !== resetHash) {
      logger.debug(`[SyncOrchestrator] Rejecting reset for ${nodeId}: local content changed since manifest`);
      return;
    }

    // Apply the canonical snapshot
    logger.info(`[SyncOrchestrator] Adopting canonical frontier for note ${nodeId}`);
    await this.noteBlob.replaceDoc(nodeId, snapshot);
  } catch (e) {
    logger.error(`[SyncOrchestrator] Failed to apply reset for note ${nodeId}`, e);
  }
});
```

---

#### [MODIFY] [note-blob.service.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/note-blob.service.ts)

Add a `replaceDoc` method for the canonical snapshot reset:

```typescript
/**
 * Replaces a note's LoroDoc entirely with a canonical snapshot.
 * Used during "Adopt Frontiers" to converge divergent histories
 * when the text content is identical.
 *
 * This is a destructive operation — the existing doc's history is discarded.
 * Only call this when you have verified that the content hasn't changed
 * via the hash guard.
 *
 * @param nodeId - The Loro tree node ID string.
 * @param snapshot - The canonical LoroDoc snapshot bytes.
 */
public async replaceDoc(nodeId: string, snapshot: Uint8Array): Promise<void> {
  const { LoroDoc } = await import('loro-crdt');
  const freshDoc = new LoroDoc();
  freshDoc.import(snapshot);
  
  // Replace in-memory cache
  this.docs.set(nodeId, freshDoc);
  
  // Persist the new snapshot and metadata
  await this.flushSnapshot(nodeId, freshDoc);
  await this.persistNoteMeta(nodeId, freshDoc);
  
  // Re-subscribe to changes
  this.subscribeDoc(nodeId, freshDoc);
  
  logger.info(`[NoteBlob] Replaced doc for ${nodeId} with canonical snapshot`);
}
```

Also add `replaceDoc` to the `INoteBlobService` interface in [interfaces.ts](file:///home/void/projects/obsidian_plugin_p2p/src/services/interfaces.ts):

```typescript
replaceDoc(nodeId: string, snapshot: Uint8Array): Promise<void>;
```

---

## Resolved Decisions

> [!NOTE]
> **Q1: `enableMdOffloading` toggle** → **Remove it. Always offload.** The non-offloaded code path is architecturally incompatible with the pure structural root. Removing it eliminates a doubled code path.

> [!NOTE]
> **Q2: Mixed-version peer compatibility** → **No backward compat needed.** System is not in production. Old `n-sync-req` messages will be silently ignored by Trystero (unregistered actions are dropped).

> [!NOTE]
> **Q3: Manifest size for large vaults** → **Acceptable for now (~850 KB for 5K notes).** A future optimization doc has been added at `docs/future-optimizations.md` to track chunked manifest exchange as a scaling improvement.

---

## Verification Plan

### Automated Tests

1. **Unit test: `IndexedDBStorageProvider` note-meta methods** — Test `putNoteMeta`, `getNoteMeta`, `getAllNoteMeta`, `deleteNoteMeta` using a mock IndexedDB (e.g. `fake-indexeddb`).
2. **Unit test: Manifest diff logic** — Test all four cases in the `note:manifest-received` handler: (a) unknown note, (b) frontiers equal, (c) hash equal but frontiers differ, (d) both differ.
3. **Unit test: `ConflictResolver` without hash** — Verify silent merge works by comparing text content instead of hash.
4. **Regression test: `applyToDisk`** — Verify that markdown files are correctly written to disk using `noteDoc.getText()` instead of hash-based CAS lookup.
5. **Run existing test suite**: `npm test` — ensure no regressions in `loro-tree-sync.test.ts`, `two-phase-sync.test.ts`, `provider-manager.test.ts`.

### Manual Verification

1. **Two-peer live editing**: Open the same vault on two devices, edit the same file. Verify both see changes in real-time without root doc churn.
2. **Offline divergence**: Edit the same file on two offline peers. Bring both online. Verify manifest handshake correctly identifies the divergent note and syncs deltas.
3. **Identical offline edits**: Make the exact same edit on two offline peers. Bring both online. Verify the hash-equality check prevents duplicate content after merge.
4. **File creation/deletion**: Create and delete files. Verify root doc only updates for structural changes (check `.loro` file size doesn't grow from typing).
5. **Root doc churn check**: Open a file and type continuously for 60 seconds. Export the root doc's frontiers before and after. They should be **identical** (no advancement from typing).
