# `src/adapters/` — Platform & External Adapters

## Purpose
Concrete implementations of the port interfaces defined in `src/core/ports.ts` and Obsidian UI/lifecycle bindings. Adapters may depend on `obsidian`, `@aws-sdk/client-s3`, browser APIs (`indexedDB`, `navigator`, `document`), and `src/core/**`.

## Subdirectories
- `storage/` — Bucket and local persistence adapters (`S3ObjectStore`, `IndexedDBLocalStore`).
- `obsidian/` — Obsidian vault, localStorage, status bar, commands, and file-open/visibility lifecycle adapters.
