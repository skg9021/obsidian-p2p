# EGM Drift Report (2026-12-12)

## README.md

- `esbuild.config.mjs:context` — Local Interface & Invariants claims `context` externalizes `22` `@codemirror/*` packages, whereas `esbuild.config.mjs` lines 244–264 externalize **21** `@codemirror/*` packages.
- `src/settings-types.ts:DEFAULT_SETTINGS` / `src/core/engine/doc-repository.service.ts:DocRepository` — Global Invariants states `DocRepository`'s `LruCache` has `(default 30, configurable 1..50)`; while `DocRepository` falls back to `30` when `settings.maxLruNoteDocs` is falsy, `DEFAULT_SETTINGS.maxLruNoteDocs` is `10`, making `10` the effective runtime default.
- `src/settings.ts:P2PSyncSettingTab.display` — Settings Reference (pre-existing docs) lists a nonexistent `Force Server Mode` setting instead of the `Local Network Mode` dropdown (`off` / `auto` / `server` / `client`), and shortens `Trash Retention Period (Days)` to `Trash Retention (Days)` and `S3 Snapshot Interval (Minutes)` to `Snapshot Interval (Min)`.
- `src/main.ts:P2PSyncPlugin.onload` / `src/ui/views/SidebarView.ts:P2PSidebarView.getDisplayText` — Troubleshooting & Diagnostics (pre-existing docs) instructs users to open the `P2P Sync Health` view from the ribbon or command palette, whereas the actual ribbon icon tooltip is `P2P History & Rooms`, the command name is `Open P2P History & Rooms`, and the view display text is `P2P Sync History`.

## src/README.md

- `src/mqtt-patched.ts:createStrategy` — Invariants claim `createStrategy` uses `reconnectPeriod: 5000` and `reconnectOnConnackError: false`, but in `src/mqtt-patched.ts` lines 88–95 both options are only set on `connectOpts` inside `if (config.mqttUsername)` (omitted when connecting without a username).

## src/adapters/README.md

No drift detected.

## src/adapters/network/README.md

- `src/adapters/network/trystero-adapter.ts:TrysteroAdapter.id` — Public `readonly id: string` property (declared on constructor) is missing from the Interface section.
- `src/adapters/network/firebase-sync.service.ts:FirebaseSyncService.initialize` — README states `vaultId` is derived via `hashFn(secretKey).slice(0, 16)`, whereas the implementation uses `roomHash.substring(0, 16)`.

## src/adapters/obsidian/README.md

- `src/adapters/obsidian/loro-syncable-document.ts:LoroSyncableDocument.getParent` — README groups `getParent` with `getRoots` and `getChildren` under "Exclude deleted nodes (`!n.isDeleted()`)", whereas `getParent` does not check `isDeleted()` on either the node or its parent.

## src/adapters/storage/README.md

- `src/adapters/storage/s3-sync.service.ts:S3SyncService.initialize` — README states `vaultId` is derived via `securityService.hashString(settings.secretKey).slice(0, 16)`, whereas the implementation uses `roomHash.substring(0, 16)`.

## src/core/README.md

No drift detected.

## src/core/interfaces/README.md

No drift detected.

## src/core/reconciler/README.md

- `src/core/reconciler/vault-reconciler.service.ts:applyToDisk` — README states the shadow node guard skips writing when "CRDT text content is empty", whereas the implementation checks `isEmptyContent` for both Markdown text (`''`) and binary content (`Uint8Array.length === 0`).
- `src/core/reconciler/vault-reconciler.service.ts:shouldDeduplicate` — README states file deduplication triggers on "equal metadata hashes or equal text content", omitting that when metadata hashes are absent it also returns `true` when `content1 === (await this.fs.read(path))` (CRDT text matches existing disk content).

## src/core/engine/README.md

- `src/core/engine/conflict-resolver.ts:ConflictResolver.resolveSemanticConflicts` — README documents the conflict suffix as `' (Conflict - <peerId[0..8]>)'` (9 characters if inclusive, inconsistent with `<nodeId[0..3]>` in `src/core/reconciler/README.md`), whereas the implementation uses `peerId.substring(0, 8)` (8 characters, indices `0..7`).
- `src/core/engine/loro.service.ts:LoroService` — README Side Effects states `LoroService` "reads/writes `IDocStorage` and `app.vault`", whereas `LoroService` only reads from `app.vault` (in `syncLocalToLoro`) and never writes to `app.vault` directly (disk writes are delegated to `reconciler.applyToDisk()`).

## src/ui/README.md

- `src/ui/loroStore.ts:loroState` — Missing invariant coverage: initialization invariant lists 12 of the 13 `LoroState` fields but omits `roomName: ''`.
- `src/ui/qr-modals.ts:QRCodeModal` / `QRScannerModal` / `ManualConnectModal` — Missing public class field coverage: `plugin: P2PSyncPlugin` (on all three classes) and `hostAddress: string = ''` (on `ManualConnectModal`) are omitted from the Interface section.

## src/ui/components/README.md

- `src/ui/components/HistoryViewOld.svelte:broadcastHistory` — Inaccurate local symbol citation: `HistoryViewOld.svelte` does not define a `broadcastHistory` symbol; `plugin.loroService.broadcastHistory()` is invoked from an inline `on:click` handler on `.p2p-view-full-btn`.
- `src/ui/components/RoomView.svelte:openTabById` — Inaccurate local symbol citation: `RoomView.svelte` does not define an `openTabById` symbol; `plugin.app.setting.openTabById(plugin.manifest.id)` is invoked from an inline `on:click` handler on `.p2p-add-room-btn`.

## src/ui/components/sidebar/README.md

No drift detected.

## src/ui/components/views/README.md

No drift detected.

## src/ui/utils/README.md

No drift detected.

## src/ui/views/README.md

No drift detected.

## src/utils/README.md

No drift detected.
