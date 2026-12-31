# UI Subsystem (`src/ui/`)

## Overview

Reactive Svelte stores bridging `SyncCore` observables into UI views, Obsidian modals for QR pairing, membership, removal, and owner recovery, plus child packages for Svelte components, `ItemView` hosts, and DOM actions.

## Modules

### `loroStore.ts` — Reactive UI Stores
- `loroState` (`Writable<LoroState>`) & `updateLoroState(patch)`: Active note/vault history state (`history`, `historyTitle`, `currentPath`, `currentDocId`, `lastUpdate`).
- `syncStatus` (`Writable<BackupStatus>`): Live backup state (`pending`, `lastConfirmedUploadAt`, `lastPollAt`, `lastOwnerSnapshotAt`, `storage`, `quarantineCount`, `readOnlyReason`, `syncHaltedReason`, `lastError`).
- `downloadQueue` (`Writable<DownloadQueueState>`): On-demand and full-copy download progress (`active`, `total`, `completed`, `running`).
- `quarantineEntries` (`Writable<QuarantineDisplayEntry[]>`): Held-back batches rendered by `Quarantine.svelte`.
- `syncWarnings` (`Writable<SyncWarning[]>`): Deduplicated sync warnings surfaced in `SyncView.svelte`.

### `link-modals.ts` — `v: 1` Invite & Re-link QR Modals
Re-exports `encodeQrPayload`, `decodeQrPayload`, `InviteQrPayload`, `RelinkQrPayload`, and `QrPayload` from `src/core/members/service.ts` alongside `LINK_QR_WARNING` (warning that the shared bucket key exposes encrypted objects and object names, never plaintext contents).

- `ShowInviteQrModal`: Validates a `v: 1` `type: 'invite'` payload, renders a 300px QR code (`qrcode`) with role/expiry subtitle, and provides clipboard copy.
- `ShowRelinkQrModal`: Validates a `v: 1` `type: 'relink'` payload (or lazy factory) and renders a QR code for reconnecting existing devices or owner recovery.
- `ScanLinkQrModal` & `dispatchScannedQr`: Accepts `v: 1` payloads only via live rear-camera scan (`html5-qrcode`), camera photo capture, gallery image upload, or pasted base64url code; validates with `decodeQrPayload` and dispatches on `type` (`'invite'` → `onInvite`, `'relink'` → `onRelink`). Always stops active camera streams in `onClose()`.

### `members/modals.ts` — Membership, Removal & Recovery Modals
- `RecoveryCodeModal` / `openRecoveryCodeModal` (`extractRecoveryChecksumGroup`, `isRecoveryGroup14Match`): Displays the 14-group Base32 recovery code once with copy action; requires typing checksum group 14 to confirm or choosing `"Skip (not recommended)"`, resolving `'confirmed' | 'skipped' | 'cancelled'`.
- `InvitePersonModal`: Creates a single-use 24-hour invite for a new person or `"Add device for…"` (`personId` locks display name and role), then opens `ShowInviteQrModal`.
- `JoinWaitingModal`: Shows the invitee's key fingerprint (`XXXX-XXXX-XXXX`), pending/expired status, expiry time, and Cancel action while queued edits wait in the outbox.
- `ApprovalModal`: Displays an incoming join request's display name, role, device name, and key fingerprint with single-flight Approve/Reject buttons.
- `RemoveModal` (`formatRemovalSuccessMessage`): Confirms removing a person or single device, warns that the vault key rotates for remaining devices, blocks removing the last owner without a recovery key, and displays the post-removal rotation notice.
- `RecoverOwnerModal` (`validateRecoveryModalInput`): Validates the 14-group recovery code (`parseRecoveryCode`), accepts display name plus either a Re-link QR (`decodeQrPayload`) or manual bucket address, credentials, `vaultId`, and `genesisHash`, and invokes `onRecover`.

## Child Packages
- [UI Components](./components/README.md): Sidebar chrome, Sync status/quarantine widgets, History views, and Diff view.
- `views/` (`P2PSidebarView`, `HistoryDiffView`): Obsidian `ItemView` wrappers hosting Svelte views in workspace leaves.
- `utils/actions.ts` (`obsidianIcon`): Svelte action mounting Obsidian SVG icons via `setIcon`.

## Verification
- `npm test -- tests/ui/` and `npm run build`.
