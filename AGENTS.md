<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **obsidian-p2p** (2060 symbols, 7492 relationships, 173 execution flows). Use the GitNexus MCP tools to understand code, assess impact, and navigate safely.

> Index stale? Run `node .gitnexus/run.cjs analyze` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? `npx gitnexus analyze` (npm 11 crash → `npm i -g gitnexus`; #1939).

## Always Do

- **MUST run impact analysis before editing any symbol.** Before modifying a function, class, or method, run `impact({target: "symbolName", direction: "upstream"})` and report the blast radius (direct callers, affected processes, risk level) to the user.
- **MUST run `detect_changes()` before committing** to verify your changes only affect expected symbols and execution flows. For regression review, compare against the default branch: `detect_changes({scope: "compare", base_ref: "main"})`.
- **MUST warn the user** if impact analysis returns HIGH or CRITICAL risk before proceeding with edits.
- When exploring unfamiliar code, use `query({search_query: "concept"})` to find execution flows instead of grepping. It returns process-grouped results ranked by relevance.
- When you need full context on a specific symbol — callers, callees, which execution flows it participates in — use `context({name: "symbolName"})`.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

## Never Do

- NEVER edit a function, class, or method without first running `impact` on it.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit changes without running `detect_changes()` to check affected scope.

## Resources

| Resource | Use for |
|----------|---------|
| `gitnexus://repo/obsidian-p2p/context` | Codebase overview, check index freshness |
| `gitnexus://repo/obsidian-p2p/clusters` | All functional areas |
| `gitnexus://repo/obsidian-p2p/processes` | All execution flows |
| `gitnexus://repo/obsidian-p2p/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
|------|---------------------|
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->

# Parallel Workspaces & PR Workflow

To prevent parallel chats, subagents, and swarms from overwriting each other or causing working-copy conflicts, **never implement features or bugfixes directly in the root workspace**. Keep the root workspace clean on `main`.

## 1. Standalone / New Chat Threads (`jj` Workspace)

When starting feature, fix, or refactor work in a standalone chat thread:

1. **Automatically create an isolated `jj` workspace** before editing any code:
   ```bash
   scripts/jj-workspace.sh create <slug> [--base <parent-bookmark>] [--prefix feat|fix|chore]
   ```
   - Independent work: omit `--base` (defaults to `main`).
   - Dependent / stacked work: pass `--base <parent-bookmark>` (e.g., `--base feat/auth-core`).
   - This creates `.workspaces/<name>`, symlinks `node_modules`, and creates the `<prefix>/<slug>` bookmark.
2. **Do all reads, edits, builds, lints, and tests inside `.workspaces/<name>`** (never edit the root checkout).
3. **Use `jj` commands exclusively** inside the workspace (do not mix `git checkout` / `git commit` in a colocated `jj` repo):
   - Describe changes: `jj -R .workspaces/<name> describe -m "<type>: <summary>"`
   - Ensure bookmark points to your commit: `jj -R .workspaces/<name> bookmark set <bookmark> -r @`
   - Push bookmark: `jj -R .workspaces/<name> git push -b <bookmark>`
4. **Open 1 PR per feature/ticket** (only after `npm run lint`, `npm run build`, and relevant `npm test` pass):
   - Independent PR: `gh pr create --base main --head <bookmark> --title "..." --body "..."`
   - Stacked PR: `gh pr create --base <parent-bookmark> --head <bookmark> --title "..." --body "Depends on #<parent-PR>\n\n..."`
5. **Automatic cleanup:** Once a PR is merged (or abandoned), delete its workspace:
   ```bash
   scripts/jj-workspace.sh delete <name>
   ```
   Or prune all merged workspaces automatically:
   ```bash
   scripts/jj-workspace.sh prune
   ```

## 2. Multi-Ticket `/swarm` Sessions (Native `workspace: "share"` + 1 PR per Ticket)

In `/swarm`, **do not** run `jj` inside `workspace: "share"` workers (Antigravity's `workspace: "share"` uses git worktrees, which do not link `.jj/`). Instead, follow this coordinator protocol:

1. **Group tickets into dependency waves** before spawning workers:
   - **Wave 1 (independent):** tickets branching from `main`.
   - **Wave 2+ (stacked):** tickets depending on an earlier wave's branch.
2. **Spawn 1 worker per ticket with `workspace: "share"`** (gives hard disk isolation and automatic workspace deletion on `kill`).
3. **Each worker's brief must specify:**
   - Its ticket scope and required verification (`npm run lint`, `npm run build`, targeted `npm test`).
   - Its dedicated git branch name (e.g., `feat/<ticket-slug>`).
   - Its base branch (`main` for Wave 1; `origin/<parent-branch>` for Wave 2+ via `git fetch origin <parent-branch> && git checkout -b <branch> origin/<parent-branch>`).
   - Completion contract: commit on `<branch>`, push (`git push -u origin <branch>`), and open its own PR (or report the pushed branch to the coordinator to open PRs in batch).
4. **Stacked PRs in swarms:**
   - Wait until the parent ticket's branch is pushed before starting dependent Wave 2 workers.
   - Open the dependent PR targeting the parent branch (`gh pr create --base <parent-branch> --head <child-branch>`) and include `Depends on #<parent-PR>` in the PR body.
5. **Safe automatic cleanup:** Never `swarm kill` a worker until its branch is pushed to `origin` (killing deletes its `share` workspace). Once pushed and verified, `kill` the worker so its workspace is deleted automatically.

## 3. Shared Guardrails

- **1 deliverable = 1 branch/bookmark = 1 PR.** Keep PRs focused and independently reviewable.
- **Restacking after parent merge:** When a parent PR merges (especially via squash-merge), rebase the child branch onto `main`, push, and retarget the child PR base to `main`:
  - In `jj`: `jj git fetch && jj rebase -s <child-root> -d main@origin && jj git push -b <child-bookmark>`
  - On GitHub: `gh pr edit <child-PR> --base main`
- **Never commit `.workspaces/`** — it is excluded in `.gitignore`, `.geminiignore`, `.eslintrc.cjs`, `jest.config.js`, and `tsconfig.json`.
