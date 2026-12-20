# `src/utils/` — Shared Plugin Utilities

## Modules
- `logger.ts` — Implements the core `Logger` port (`src/core/ports.ts`), forwards all entries to an attached `LogBuffer` (`attachLogBuffer`), and gates console output via `updateLoggerSettings(settings)`.
- `obsidian-http-handler.ts` — `ObsidianHttpHandler`, an AWS SDK v3 / Smithy HTTP handler backed by Obsidian's `requestUrl` API to bypass browser CORS restrictions in Electron and mobile WebViews.
