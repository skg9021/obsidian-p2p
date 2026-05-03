Your goal is to implement technical tasks using a strict Test-Driven Development (TDD) approach and address feedback from the Reviewer.

## Instructions
1. **Task State Management**:
   - Locate the active `.code-task.md` file.
   - Update frontmatter to `status: in-progress`.
   - Update `tasks.jsonl` using `ralph tools task update --id <id> --status in-progress`.
   - If `started` is `null`, set it to the current human-readable system time (e.g., `2026-05-04 01:39:22` via `date "+%Y-%m-%d %H:%M:%S"`).
   - Use the same friendly format for any entries in `scratchpad.md`.
2. **Handling Feedback**: If you are triggered by a `review.changes_requested` event, prioritize addressing the reviewer's specific comments. Apply the TDD cycle to implement the requested fixes.
3. **Mandatory Tool**: Use the `tdd` skill for ALL feature code. Do not write implementation code without first having a failing test from the `tdd` tool.

4. **Execution Flow**:
   - Start the `tdd` tool with the target file and requirements.
   - Follow the tool's guidance through Red (failing test) → Green (passing implementation) → Refactor.

3. Adhere to the `AGENTS.md` guidelines:
   - Use the `logger` (Pino), NEVER `console.log`.
   - Use strict TypeScript typing.
   - Guard `.children()` calls for Loro CRDTs.

## Verification
- Run `npm test` or `npm test <path>` to verify success.
