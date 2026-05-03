# Agent Guidelines: Obsidian P2P Plugin

These rules apply to all AI agents working on this codebase.

## 1. Code Standards & Architecture
- **Logging**: NEVER use `console.log`. Use the `logger` instance.
  - Usage: `import { logger } from "./utils/logger";` then `logger.info(...)`, `logger.error(...)`.
- **CRDT Safety (Loro)**: Always guard `.children()` calls. 
  - Pattern: `(node.children() || [])` to prevent "is not iterable" errors.
- **P2P Transport**: Favor batching for high-frequency updates (e.g., keystrokes).
- **TypeScript**: Strict typing is required. Avoid `any`.

## 2. Transparency & Reasoning
- **Thought Process**: Before taking any action (writing files, running tests), you MUST output a "Reasoning/Plan" section in your response. This section should clearly explain what you are about to do and why.
- **Tool Usage**: Prefer using built-in file manipulation tools. For searching, use `ripgrep` (`rg`) if available.
- **System Time**: Always use the system clock for timestamps in logs (`scratchpad.md`) and `.code-task.md` frontmatter. Run the command `date "+%Y-%m-%d %H:%M:%S"` to get a human-readable format.

## 3. Testing & TDD
- **TDD First**: Use the `tdd` skill for every feature implementation.
- **Test Command**: `npm test` or `npm test <path_to_test>`.
- **Public API**: Tests should exercise public interfaces, not internal implementation details.

## 3. Git Workflow
- **Direct Commits**: Implement changes directly on the current development branch.
- **Commits**: Use descriptive commit messages. Commit once the task is complete and tests pass.
- **Pushing**: The scheduler will handle pushing changes once the task is marked as verified.

## 4. Workflow & State
- **Task Management**: For every task assigned, you MUST update the corresponding `tasks.md` file.
  - Mark as `[/]` when starting.
  - Mark as `[x]` when finished and verified.
- **Verification**: Do not mark a task as `[x]` unless you have run the tests and they pass.

## 5. Deployment
- **Target Vault**: When asked to deploy, create the directory `<vault_path>/.obsidian/plugins/obsidian-plugin-p2p` and copy `main.js`, `manifest.json`, and `styles.css`.