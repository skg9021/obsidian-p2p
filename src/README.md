# src

## Overview
Root TypeScript source package for the Obsidian Plugin P2P extension. Hosts the Obsidian `Plugin` entry point (`main.ts`), phased composition root (`bootstrapper.ts`), settings schema and tab UI (`settings-types.ts`, `settings.ts`), CodeMirror 6 live-cursor extension (`cursor-extension.ts`), AES-GCM encryption service (`security.ts`), patched Trystero MQTT signaling strategy (`mqtt-patched.ts`), and internal runtime tuning constants (`dev-config.ts`). Coordinates the four architectural subsystems under `adapters/`, `core/`, `ui/`, and `utils/`.

## Interface
- `[main.ts:P2PSyncPlugin]` — Default-exported Obsidian `Plugin` subclass exposing `settings`, `bootstrapper`, `connectedClients`, `saveSettingsDebounced`, `reloadLocalStrategyDebounced`, service proxy getters (`events`, `loroService`, `docRepository`, `networkManager`, `syncOrchestrator`, `fileTransfer`, `security`, `leaderElection`, `s3Sync`, `configSharing`, `localServer`, `localHostElection`), and lifecycle methods (`onload`, `activateView`, `initializeP2P`, `refreshHistory`, `reloadLocalStrategy`, `reloadMqttStrategy`, `requestConfigFromPeer`, `shareConfigWithPeer`, `getRoomName`, `onunload`, `loadSettings`, `saveSettings`, `confirmReset`).
- `[bootstrapper.ts:P2PBootstrapper]` — Composition root (`constructor(events: Events)`) exposing instantiated core/adapter services and lifecycle methods `boot(plugin, app, settings, events)`, `getStateTracker()`, `waitUntilReady()`, and `destroy()`.
- `[settings-types.ts:LocalNetworkMode]` — Union type `'off' | 'auto' | 'server' | 'client'`.
- `[settings-types.ts:P2PSettings]` — Plugin configuration interface (identity, secret key, MQTT/WebRTC/local sync, debug logging, user color, mailbox backend credentials, S3 sync, trash/snapshot/file-size limits, markdown offloading).
- `[settings-types.ts:DEFAULT_SETTINGS]` — Default `P2PSettings` object.
- `[settings-types.ts:ENABLE_QR_FUNCTIONALITY]` — Boolean feature flag constant (`false`).
- `[settings.ts:P2PSyncSettingTab]` — Obsidian `PluginSettingTab` subclass (`constructor(app, plugin)`, `updatePeerList()`, `display()`); re-exports `P2PSettings`, `DEFAULT_SETTINGS`, `ENABLE_QR_FUNCTIONALITY`, and `LocalNetworkMode`.
- `[cursor-extension.ts:buildCursorExtension]` — Factory `(plugin: P2PSyncPlugin) => Extension` returning `[cursorTheme, cursorStateField, cursorPlugin]`.
- `[dev-config.ts:DEV_CONFIG]` & `[dev-config.ts:DevConfig]` — Readonly (`as const`) tuning constants for `noteReconciliation`, `syncPipeline`, `assetTransfer`, and `network`.
- `[mqtt-patched.ts:joinRoom]`, `[mqtt-patched.ts:closeAllClients]`, `[mqtt-patched.ts:getRelaySockets]`, `[mqtt-patched.ts:selfId]`, `[mqtt-patched.ts:defaultRelayUrls]` — Patched Trystero MQTT signaling strategy entry points and client lifecycle controls.
- `[security.ts:SecurityService]` — AES-GCM encryption and SHA-256 hashing service (`constructor(secret)`, `deriveKey(password)`, `encrypt(data)`, `decrypt(cipherText)`, `hashString(str)`).

### Subdirectories
- [adapters](./adapters/README.md) — Network transport/signaling/mailbox adapters, Obsidian Vault/Loro document adapters, and IndexedDB/S3 storage providers.
- [core](./core/README.md) — Obsidian-decoupled interfaces, CRDT and P2P sync engine runtime, and bidirectional filesystem-to-CRDT vault reconciler.
- [ui](./ui/README.md) — Reactive Svelte sync state store, local-network pairing modals, Obsidian `ItemView` wrappers, and Svelte sidebar/diff/history components.
- [utils](./utils/README.md) — Shared utility primitives (`GreedyBatcher`, `LruCache`, `logger`, `NodeMetadata`, history helpers) and `requestUrl`-backed Fetch/Smithy HTTP handlers.

## Invariants
- `[bootstrapper.ts:P2PBootstrapper.constructor]` — `NetworkManager` and the `'local'`, `'mqtt'`, and `'webrtc'` `TrysteroAdapter` instances are registered synchronously before `boot()`.
- `[bootstrapper.ts:P2PBootstrapper.boot]` — Enforces phased `SystemState` transitions `BOOTING -> HYDRATING -> RECONCILING -> RECONCILED -> READY`, resetting to `BOOTING` on critical failure; does not call `networkManager.connectAll` because `localHostElection` manages the `'local'` adapter; uses `settings.secretKey || 'p2p-default-room'` as `roomName` for MQTT/WebRTC.
- `[main.ts:P2PSyncPlugin.onload]` — The `'p2p-full-reset'` command requires `SystemState.READY` and user confirmation via `confirmReset()` before invoking `loroService.fullReset`.
- `[main.ts:P2PSyncPlugin.bindPersistentEvents]` & `[main.ts:P2PSyncPlugin.refreshHistory]` — Workspace `'file-open'` listener, 3000ms history polling interval, and `refreshHistory` return early while system state `< SystemState.READY`; per-note history loads only when `activeFile.extension === 'md'`.
- `[main.ts:P2PSyncPlugin.loadSettings]` & `[main.ts:P2PSyncPlugin.getRoomName]` — Empty or `'Obsidian-Device-'`-prefixed `deviceName` is replaced via `LoroIdentityManager.getOrCreateDeviceName()`; `getRoomName()` falls back to `'default-room'` when `settings.secretKey` is falsy.
- `[settings-types.ts:P2PSettings.mailboxBackend]` & `[settings-types.ts:P2PSettings.debugLevel]` — `mailboxBackend` is mutually exclusive across `'none' | 'firebase' | 'redis'`; `debugLevel` is constrained to `'info' | 'debug' | 'trace'`; `[settings-types.ts:ENABLE_QR_FUNCTIONALITY]` is hardcoded to `false`.
- `[settings.ts:P2PSyncSettingTab.display]` — Disabling `enableLocalSync` forces `localNetworkMode = 'off'` (and enabling from `'off'` sets `'auto'`); mobile disables desktop port/IP settings for `'auto'`/`'server'`; `syncDeltaFrequency` is bounded to `500..5000` (step `100`) and `maxLruNoteDocs` to `1..50` (step `1`); `maxSyncFileSize` coerces via `Number(value) || 10`; `localSyncPort` and `manualServerPort` coerce via `Number(value) || 3030`; `Push Snapshot Now` throws if `!this.plugin.s3Sync`.
- `[cursor-extension.ts:computeDecorations]` & `[cursor-extension.ts:buildCursorExtension]` — Skips local peer and mismatched/incomplete peers, clamps offsets to `[0, docLength]`, sorts decorations by ascending `from`, and broadcasts presence only when `activeFile` exists, editor has focus, and cursor or file changed.
- `[mqtt-patched.ts:closeAllClients]` & `[mqtt-patched.ts:createStrategy]` — `closeAllClients` always resets the module strategy closure; `createStrategy` uses adaptive announce intervals (`5000ms` for the first 3 announces, then `60000ms`), `reconnectPeriod: 5000`, `reconnectOnConnackError: false`, and ignores `'error'` events containing `'disconnecting'`.
- `[security.ts:SecurityService]` — Derives a 16-byte salt from the UTF-8 secret prefix and a non-extractable 256-bit AES-GCM `CryptoKey` via PBKDF2 (`SHA-256`, `100000` iterations); `encrypt`/`decrypt` throw `'Security Key not ready'` when `this.key` is null; `encrypt` generates a fresh 12-byte IV per call and `decrypt` returns `null` on parse/decryption failure.

## Side Effects
- `[main.ts:P2PSyncPlugin.onload]` & `[main.ts:P2PSyncPlugin.onunload]` — Loads/saves plugin data via Obsidian `loadData()`/`saveData()`, configures global `logger`, registers views (`VIEW_TYPE_P2P_SIDEBAR`, `VIEW_TYPE_HISTORY_DIFF`), ribbon icon, 6 commands, setting tab, status bar DOM, workspace listeners, a 3000ms `window.setInterval`, CodeMirror cursor extension, and tears down `s3Sync` and `bootstrapper` on unload.
- `[bootstrapper.ts:P2PBootstrapper.boot]` & `[bootstrapper.ts:P2PBootstrapper.destroy]` — Opens IndexedDB `p2p-note-blobs-${vaultId}`, dynamically imports and initializes `loro-crdt` WASM (`initLoro()`), audits local vault disk, registers reconciler/network listeners, initializes optional S3/local/MQTT/WebRTC services, shows Obsidian `Notice` on errors, and stops/flushes/destroys all services on teardown.
- `[settings.ts:P2PSyncSettingTab.display]` — Rebuilds settings DOM, mutates and persists `plugin.settings`, updates `LoroIdentityManager` and Loro ephemeral presence, triggers network strategy reloads and S3 reconfiguration/snapshots, dynamically imports QR modals and Firebase/Redis/S3 clients for live connection tests, and displays Obsidian `Notice` alerts.
- `[cursor-extension.ts:buildCursorExtension]` — Creates caret/label DOM widgets, subscribes to `loro.ephemeral` changes, schedules `setTimeout(..., 0)` CodeMirror dispatches, and calls `loro.updatePresence()`.
- `[mqtt-patched.ts:createStrategy]` & `[mqtt-patched.ts:closeAllClients]` — Opens/closes WebSocket MQTT broker connections via `mqtt.connect()`, mutates module-level `activeClients`/`sockets`/`msgHandlers`/`currentStrategy`, and publishes/subscribes on signaling topics.
- `[security.ts:SecurityService]` — Invokes Web Crypto API (`crypto.subtle.importKey`, `deriveKey`, `encrypt`, `decrypt`, `digest`, `getRandomValues`) and triggers unawaited key derivation in the constructor.
- `[settings-types.ts:DEFAULT_SETTINGS]` — Calls `Math.random()` at module load time for default `deviceName` and `userColor`.

## Verification
- Run: `npm test`
