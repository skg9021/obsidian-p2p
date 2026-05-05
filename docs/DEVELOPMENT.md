# Development Guide: Obsidian P2P Sync

This guide is for developers who want to build, debug, or contribute to the plugin.

## Prerequisites
- **Node.js**: v24.0.0 or later (required by `package.json`).
- **npm**: Standard with Node.js.

## Setup
1. Clone the repository.
2. Install dependencies:
   ```bash
   npm install
   ```

## Workflow Commands

### Development Build
Starts esbuild in watch mode. Every time you save a file, `main.js` and `styles.css` will be updated.
```bash
npm run dev
```

### Production Build
Runs TypeScript checks and generates a minified build.
```bash
npm run build
```

### Linting
Checks code style using ESLint.
```bash
npm run lint
```

## Local Testing in Obsidian
1. Create a test vault.
2. Create the directory `.obsidian/plugins/obsidian-plugin-p2p/` inside the test vault.
3. Symlink or copy `main.js`, `manifest.json`, and `styles.css` from this project to that directory.
4. Reload Obsidian or the plugin.

## Core Architecture
See the [ARCHITECTURE.md](./ARCHITECTURE.md) for a deep dive into how the services are structured.

## Logging
We use a custom `logger` instance. **NEVER** use `console.log`.
```typescript
import { logger } from "./utils/logger";
logger.info("Something happened");
logger.error("Something went wrong", error);
```

## CRDT Safety (Loro)
Always guard `.children()` calls on Loro nodes to prevent iteration errors:
```typescript
(node.children() || [])
```
