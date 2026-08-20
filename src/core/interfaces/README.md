# Core Interfaces

## Overview
Defines the foundational TypeScript contracts, wire-protocol discriminated unions, storage abstractions, and lifecycle enums shared across the core synchronization engine, vault reconciler, transport adapters, and storage backends.

## Interface
- `[index.ts:re-exports]` Re-exports `LoroDoc`, `LoroTree`, `LoroMap`, `EphemeralStore`, `LoroTreeNode` (from `loro-crdt`); `PeerInfo`, `ConnectionStatus`, `SignalingStatus` (from `./p2p-types`); `P2PSettings` (from `../../settings`); `NoteLocalMeta`, `IDocStorage`, `IMetadataStorage`, `IMappingStorage` (from `./storage`); `SyncMessage`, `INetworkAdapter`, `INetworkManager` (from `./network`).
- `[index.ts:SystemState]` Enum defining lifecycle phases: `BOOTING = 0`, `HYDRATING = 1`, `RECONCILING = 2`, `RECONCILED = 3`, `READY = 4`.
- `[index.ts:IDestroyable]` Cleanup lifecycle interface (`destroy(): Promise<void> | void`).
- `[index.ts:ISystemStateTracker]` Lifecycle state tracker interface extending `IDestroyable` (`getState`, `setState`, `onStateChange`, `waitUntilReady`).
- `[index.ts:INodeMetadata]` CRDT node metadata interface (`filename`, `type: 'file' | 'folder'`, `ctime`, `mtime`, optional `hash`, index signature).
- `[index.ts:IDocRepository]` Per-note `LoroDoc` lifecycle and persistence interface (`initialize`, `getDoc`, `importRemoteUpdate`, `getStoredSnapshot`, `computeHash`, `storeExternalSnapshot`, `getVV`, `setMainPeerId`, `flushAll`, `destroy`, `getNoteMeta`, `buildManifest`, `deleteNoteMeta`, `replaceDoc`, `garbageCollect`).
- `[index.ts:ILoroCore]` Central WASM-backed Loro CRDT manager interface (`initialize`, `doc`, `tree`, `vaultRegistry`, `presenceMap`, `ephemeral`, `peerIdStr`, `exportUpdate`, `importUpdate`, `exportSnapshot`, `importSnapshot`, `reset`, `destroy`).
- `[index.ts:IVaultSyncService]` Vault synchronization interface (`initialize`, `applyToDisk`, `handleLocalRename`, `handleLocalDelete`, `handleLocalModify`, `getOrCreateNode`, `bootstrapGenesisVault`, `auditDisk`, `isRemoteUpdate`).
- `[index.ts:ITreeIndexService]` Bidirectional path-to-NodeID cache interface (`getPath`, `getIDByPath`, `updateCache`, `deleteCache`, `clearCache`, `syncCache`, `getNodeById`, `getNodeByPath`, `getCachedPath`).
- `[index.ts:IFileSystem]` Obsidian-decoupled filesystem primitives (`read`, `readBinary`, `write`, `writeBinary`, `delete`, `rename`, `exists`, `mkdir`, `listRecursive`, `stat`, `hash`).
- `[index.ts:ISyncableDocument]` CRDT-backed syncable vault document interface extending `IDestroyable` (`createNode`, `moveNode`, `deleteNode`, `getMetadata`, `setMetadata`, `deleteMetadata`, `getText`, `setText`, `getBinary`, `setBinary`, `hasBinary`, `refreshMetadataHash`, `getRoots`, `getChildren`, `getParent`, `peerId`, `initialize`, `transact`, `onRemoteChange`, `offRemoteChange`, `getAllRegistryNodeIds`, `findNodeByFilename`).
- `[index.ts:IVaultWatcher]` Filesystem watcher interface extending `IDestroyable` (`onEvent`, `ignoreNext`, `start`, `stop`).
- `[index.ts:VaultEvent]` Atomic vault change event type (`type: 'create' | 'modify' | 'delete' | 'rename'`, `path`, optional `oldPath`, `isFolder`).
- `[mailbox-backend.interface.ts:MailboxBackend]` Interface for batched Yjs CRDT delta mailbox backends (`initialize`, `pushDelta`, `pullDeltas`, `purge`, optional `testConnection`, `destroy`).
- `[mailbox-backend.interface.ts:MailboxDelta]` Mailbox delta entry (`id`, `delta`, `peerId`).
- `[network.ts:SyncMessage]` Discriminated union wire protocol covering 21 message types: Loro core (`update`, `loro-snap`, `loro-sync-h`, `loro-sync-p`, `sync-vv-req`, `sync-vv-res`), file/node registry (`f-probe`, `f-probe-res`, `n-upd`, `n-push`, `n-req`, `n-snap`, `n-manifest`, `n-reset`, `n-vv-req`, `n-vv-res`), presence/awareness (`presence`, `cursor`, `awareness`), and config (`config-req`, `config-share`).
- `[network.ts:PanicPayload]`, `[network.ts:SelectionRange]`, `[network.ts:ProbeResponsePayload]`, `[network.ts:PresencePayload]`, `[network.ts:CursorPayload]`, `[network.ts:AwarenessPayload]`, `[network.ts:ConfigReqPayload]`, `[network.ts:ConfigSharePayload]` Typed message payload interfaces.
- `[network.ts:INetworkAdapter]` Transport adapter interface extending `IDestroyable` (`id`, `connect`, `disconnect`, `broadcast`, `send`, `onMessage`, `onPeerJoin`, `onPeerLeave`, `getPeers`, `getStatus`).
- `[network.ts:INetworkManager]` Multi-adapter multiplexer interface extending `IDestroyable` (`registerAdapter`, `getAdapters`, `getAdapter`, `connectAll`, `disconnectAll`, `broadcast`, `send`, `onMessage`, `onPeerJoin`, `onPeerLeave`, `getPeers`).
- `[p2p-types.ts:PeerInfo]`, `[p2p-types.ts:PeerState]`, `[p2p-types.ts:AssetRegistryEntry]`, `[p2p-types.ts:TransferProgress]`, `[p2p-types.ts:ConflictItem]`, `[p2p-types.ts:RegistryMetadata]`, `[p2p-types.ts:NoteUpdatePayload]`, `[p2p-types.ts:NotePushPayload]`, `[p2p-types.ts:NoteResetPayload]`, `[p2p-types.ts:NoteVVPayload]`, `[p2p-types.ts:ConnectionStatus]`, `[p2p-types.ts:SignalingStatus]` Peer discovery, transfer progress, conflict, and CRDT payload types.
- `[storage.ts:NoteLocalMeta]` Cached local sync metadata (`hash`, `frontiers`, `versionVector`, `lastModified`).
- `[storage.ts:IDocStorage]` Binary CRDT snapshot persistence interface (`load`, `save`, `loadSubdocs`, `remove`).
- `[storage.ts:IMetadataStorage]` Note sync metadata persistence interface (`getNoteMeta`, `putNoteMeta`, `getAllNoteMeta`, `deleteNoteMeta`).
- `[storage.ts:IMappingStorage]` Path-to-NodeID mapping persistence interface (`getMapping`, `putMapping`, `deleteMapping`, `getAllMappings`).

## Invariants
- `[index.ts:SystemState]` Lifecycle phases are strictly ordered integers: `BOOTING (0) -> HYDRATING (1) -> RECONCILING (2) -> RECONCILED (3) -> READY (4)`.
- `[index.ts:IDestroyable]` Implementations of `destroy()` must be idempotent and safe to call multiple times.
- `[index.ts:IFileSystem]` Implementations must provide atomic writes to prevent data corruption.
- `[index.ts:VaultEvent]` `oldPath` is only populated when `type === 'rename'`.
- `[mailbox-backend.interface.ts:MailboxBackend]` `pullDeltas(sinceId)` must return deltas ordered oldest-first (and all available deltas if `sinceId` is `null`); `purge(upToId)` is leader-only and purges all entries if `upToId` is `null`.
- `[network.ts:SyncMessage]` Every message transmitted over any `INetworkAdapter` must conform to the `SyncMessage` discriminated union.
- `[p2p-types.ts:TransferProgress]` `progress` is bounded to `0.0 - 100.0` and `status` is restricted to `'downloading' | 'uploading' | 'completed'`.
- `[p2p-types.ts:RegistryMetadata]` Documents MD5 for notes and SHA-256 for binaries, whereas `[storage.ts:NoteLocalMeta]`, `[index.ts:IDocRepository]`, and `[index.ts:IFileSystem]` specify SHA-256.
- `[storage.ts:NoteLocalMeta]` Caches `versionVector` alongside `frontiers` and `hash` to support O(1) handshake comparisons without deserializing full CRDT blobs.

## Side Effects
- None

## Verification
- Run: `npm test`
