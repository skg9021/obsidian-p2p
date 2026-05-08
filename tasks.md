# Tasks: Migrate Sidebar UI to Melt UI

- [x] Migrate UI from `bits-ui` to `melt-ui`
    - [x] Update dependencies (`package.json`)
    - [x] Configure `esbuild.config.mjs` for Melt UI
    - [x] Refactor `main.ts` to remove `bits-ui` debug code
    - [x] Refactor `Sidebar.svelte` to use Melt UI Tabs builder
    - [x] Restore Sidebar UI skeleton with placeholder views
    - [x] Fix `ReferenceError: SyncView is not defined` by correcting build pipeline
    - [x] Restore `preprocessMeltUI` to resolve `[MELTUI ERROR]`
    - [x] Deploy fixed build to test vault
    - [x] Verify "Sync", "Rooms", and "History" tabs are present and functional
- [x] Clean up redundant build artifacts (bits-ui specific)
- [x] Replace top ribbon with icon navigation in Sidebar
    - [x] Import Material Symbols Outlined in `styles.css`
    - [x] Update `Sidebar.svelte` template with icon buttons
    - [x] Apply `p2p-nexus` theme tokens to navigation buttons

