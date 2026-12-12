# UI Subsystem

## Overview
Reactive Svelte state store, local-network pairing modals (QR generation, QR scanning, and manual IP connection), and child UI packages (Svelte components, Obsidian `ItemView` wrappers, and Svelte DOM utilities) for the P2P Sync plugin.

## Interface
- `[loroStore.ts:CollatedSession]`: Re-exported type from `../core/engine/history-collator` representing a collated history session.
- `[loroStore.ts:HistoryItem]`: Exported interface with fields `peerId`, `peerName`, `timestamp`, `message`, `lamport`, `frontiers`, and `deps`.
- `[loroStore.ts:LoroState]`: Exported interface representing reactive UI sync state (`peers`, `status`, `lastUpdate`, `roomName`, `isSyncing`, `history`, `historyTitle`, `currentDoc`, `currentNodeId`, `isDetached`, `currentFrontiers`, `activeTransfers`, `conflicts`).
- `[loroStore.ts:loroState]`: Exported Svelte `Writable<LoroState>` store holding the plugin's reactive sync state.
- `[loroStore.ts:docStore]`: Exported Svelte `Writable<LoroDoc | null>` store holding the active `LoroDoc` instance.
- `[loroStore.ts:updateLoroState]`: Exported bridge function `(patch: Partial<LoroState>) => void` that shallow-merges partial state updates into `loroState`.
- `[qr-modals.ts:QRCodeModal]`: Exported Obsidian `Modal` subclass (`constructor(app, plugin)`, `onOpen()`, `onClose()`) displaying a scannable QR code for local network connection.
- `[qr-modals.ts:QRScannerModal]`: Exported Obsidian `Modal` subclass (`constructor(app, plugin)`, `onOpen()`, `startScanner()`, `handleScanSuccess(decodedText)`, `onClose()`) for scanning connection QR codes via camera or image file upload.
- `[qr-modals.ts:ManualConnectModal]`: Exported Obsidian `Modal` subclass (`constructor(app, plugin)`, `onOpen()`, `onClose()`) for manually entering a Host IP:port and connecting in client mode.
- [UI Components](./components/README.md): Core Svelte components for sidebar chrome, status panels, icon wrappers, and nested tab/view subpackages.
- [UI Utilities](./utils/README.md): Shared Svelte action utility (`obsidianIcon`) for rendering Obsidian SVG icons.
- [Obsidian ItemViews](./views/README.md): Obsidian `ItemView` wrappers (`HistoryDiffView`, `P2PSidebarView`) hosting Svelte views in workspace leaves.

## Invariants
- `[loroStore.ts:loroState]`: Initialized with `status: 'disconnected'`, `isSyncing: false`, `isDetached: false`, `historyTitle: 'Global Activity'`, `currentDoc: null`, `currentNodeId: null`, `lastUpdate: Date.now()`, and empty arrays for `peers`, `history`, `currentFrontiers`, `activeTransfers`, and `conflicts`.
- `[loroStore.ts:updateLoroState]`: Shallow-merges `patch` into existing `loroState` (`{ ...s, ...patch }`) so omitted keys retain their current values.
- `[qr-modals.ts:QRCodeModal.onOpen]`: Requires `plugin.localHostElection.isLocalHost` to be true before generating the QR code; attempts `promoteToHost(roomName)` if false and aborts with an error message if promotion fails.
- `[qr-modals.ts:QRCodeModal.onOpen]`: Serializes QR payload strictly as JSON `{ url: discoveredLocalAddress, key: secretKey }` rendered at width `300` and margin `2`.
- `[qr-modals.ts:QRScannerModal.handleScanSuccess]`: Requires decoded JSON payload to contain truthy `url` and `key` fields; missing fields or JSON parse failures show a `Notice` and restart the camera scanner.
- `[qr-modals.ts:QRScannerModal.onClose]`: Stops active scanning whenever `html5Qrcode.isScanning` is true before calling `html5Qrcode.clear()` and emptying `contentEl`.
- `[qr-modals.ts:ManualConnectModal.onOpen]`: Rejects empty `hostAddress` with a `Notice`; normalizes URLs by prepending `'ws://'` if neither `'ws://'` nor `'wss://'` is present and appending `plugin.settings.localSyncPort || 3030` when no `':'` port delimiter is present.

## Side Effects
- `[loroStore.ts:updateLoroState]`: Mutates the global `loroState` Svelte writable store and notifies subscribed UI components.
- `[qr-modals.ts:QRCodeModal.onOpen]`: May promote the local peer to LAN signaling host (`plugin.localHostElection.promoteToHost`), generates a QR code data URL via `QRCode.toDataURL`, mutates modal DOM (`contentEl`), and logs errors via `logger.error`.
- `[qr-modals.ts:QRScannerModal.onOpen]`: Mutates modal DOM (`contentEl`), attaches a file input `'change'` listener calling `html5Qrcode.scanFile(file, true)`, and starts rear-camera video capture via `Html5Qrcode.start({ facingMode: 'environment' })`.
- `[qr-modals.ts:QRScannerModal.handleScanSuccess]`: Stops camera scanning, mutates `plugin.settings.secretKey` and `plugin.settings.discoveredLocalAddress`, calls `plugin.security.deriveKey(payload.key)`, persists settings via `plugin.saveSettingsDebounced()`, displays Obsidian `Notice`s, connects via `plugin.localHostElection.connectLocalClient(payload.url, roomName)`, and closes the modal (or restarts scanner on error).
- `[qr-modals.ts:QRScannerModal.onClose]`: Stops active camera stream (`html5Qrcode.stop`), releases scanner resources (`html5Qrcode.clear`), and empties `contentEl`.
- `[qr-modals.ts:ManualConnectModal.onOpen]`: Mutates modal DOM (`contentEl`); on Connect click, mutates `plugin.settings` (`enableLocalSync = true`, `localNetworkMode = 'client'`, `manualServerAddress`, `manualServerPort`, `discoveredLocalAddress`), persists settings via `plugin.saveSettingsDebounced()`, displays Obsidian `Notice`s, calls `plugin.reloadLocalStrategy()`, logs errors via `logger.error`, and closes the modal.

## Verification
- Run: `npm test`
