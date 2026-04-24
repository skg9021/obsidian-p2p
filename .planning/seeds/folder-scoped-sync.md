---
title: Folder-Scoped Sync
trigger_condition: >
  After the layer boundary refactor (IDocStorage / INetworkAdapter / IFileSystem) lands
  and the codebase is stable for open sourcing. Do not build on the entangled architecture.
planted_date: 2026-04-24
context: >
  Emerged from architecture exploration session. User wants to let users select which vault
  folders participate in P2P sync, and optionally sync only with specific peers/rooms.
---

# Seed: Folder-Scoped Sync

## The Idea

Allow users to define a **sync scope** — a set of vault folders that participate in P2P
synchronization. Files outside the scope are never added to the Loro CRDT tree and never
shared with peers.

Additionally, allow scoping sync to **specific rooms or peers** — so a user could have one
room for a work folder and a separate room for a personal folder.

## Why Defer Until After Refactor

This feature requires clean seams that don't exist yet:

- The folder filter logic must live in `VaultReconciler` (application layer), checking whether
  a file path is in-scope before creating a CRDT node.
- Room/peer scoping requires `INetworkAdapter` to gate which peers can receive which documents.
- Building this in the current entangled codebase would mean the filter logic gets baked into
  `VaultSyncService` (which also does network ops), making it impossible to test or refactor later.

## Rough Design (when the time comes)

```typescript
// Part of plugin settings
interface SyncScope {
  includedFolders: string[]        // e.g. ["Work/", "Shared/"]
  excludedPatterns: string[]       // e.g. ["*.private.md", ".obsidian/"]
  roomBinding?: string             // optional: bind scope to a specific room name
}
```

`VaultReconciler.getOrCreateNode(path)` checks `SyncScope.includedFolders` before
creating a CRDT node. If out of scope, it is silently ignored.

The root CRDT tree only contains in-scope nodes. Peers never see out-of-scope files.

## Related Features

- Per-room ACLs (whitelist specific peer IDs per room)
- Selective re-sync (resync only a specific folder on demand)
- Obsidian Canvas block-level scoping (sync individual canvas blocks, not the whole file)
