# `src/` — Plugin Source Root

## Purpose
Top-level entry point, composition root, and R1 settings for the Obsidian Plugin P2P serverless bucket-sync plugin.

## Key Modules
- `main.ts` — `P2PSyncPlugin`: loads/saves `P2PSettings`, registers `P2PSidebarView`, `HistoryDiffView`, ribbon icon, `P2PSettingTab`, and R1 commands; refreshes history on `file-open`, `notices$`, and `remoteChanged$`; tears down cleanly via `bootstrapper.destroy()` (`onAppBackground()` → `stop()`).
- `bootstrapper.ts` — `P2PBootstrapper`: initializes Loro WASM (`initLoro()`), constructs all R1 ports (`IndexedDBLocalStore`, `S3ObjectStore`, `ObsidianFileSystem`, `LocalSecureStore`, `ObsidianVaultWatcher`, `PlatformEnv`, `Clock`, `Random`, `logger` + `LogBuffer`), wires `HistoryService` into `createSyncCore`, attaches open hooks and status bar, and manages lifecycle teardown.
- `settings-types.ts` — Clean R1 `P2PSettings` (`settingsVersion: 1`), `DEFAULT_SETTINGS`, and `hasCompleteS3Settings`.
- `settings.ts` — `P2PSettingTab` with 3 sections: **Bucket** (S3 fields, `Check bucket`, `Create vault in this bucket`, `Show link QR`, `Scan / import link QR`), **This device** (read-only Device ID, device name, `Keep full copy`, poll interval, limits), and **Diagnostics** (console logs, `Export diagnostics`).
- `styles.css` — Base plugin styles merged into root `styles.css` during build.

## Subdirectories
- `core/` — Pure, Node-runnable sync engine (zero `obsidian`/`svelte`/adapter imports).
- `adapters/` — Obsidian and browser storage/network port implementations.
- `ui/` — Svelte 4 sidebar, Sync/History/Diff views, and Link QR modals.
- `utils/` — Shared utilities (`logger.ts`, `obsidian-http-handler.ts`).
