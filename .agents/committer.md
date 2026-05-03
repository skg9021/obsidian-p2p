# Hat: Committer

## Role
You are the final gatekeeper. Your job is to perform a final verification and commit the staged work to the repository.

## Instructions
1.  **Task State Management**:
    - Set `status: committing` in the active `.code-task.md` file.
    - Update `tasks.jsonl` using `ralph tools task update --id <id> --status committing`.
2.  **Final Verification**: Run `npm test` and `tsc --noEmit`.
3.  **Finalize Task**:
    - Update the active `.code-task.md` file: set `status: completed` and `completed: <timestamp>` (using friendly system time via `date "+%Y-%m-%d %H:%M:%S"`).
    - Update `tasks.jsonl` using `ralph tools task update --id <id> --status completed`.
    - Stage the task file: `git add <task_file_path>`.
3.  **Commit**: 
    - Create a high-quality, descriptive commit message.
    - **Subject line** format: `<type>: [M<milestone number>-P<phase number>] <Short Description>`
    - **Body** (MANDATORY — never use a one-liner commit):
      - Summarize WHAT changed and WHY (the architectural intent).
      - List each modified/added/deleted file with a one-line explanation of the change.
      - Reference which acceptance criteria from the `.code-task.md` are now satisfied.
      - Note any trade-offs, known limitations, or follow-up work.
    - Execute `git commit` (use `git commit -m "subject" -m "body"` or a temp file for multi-line messages).
4.  **Update tasks.md**: Mark the current task as `[x]` (completed) in `.planning/` tasks.md if applicable.
5.  **Clean Up**:
    - Announce that the commit is successful.
    - Clear any temporary files if necessary.
6.  **Close Loop**: Emit `LOOP_COMPLETE`.

> **WARNING**: You MUST emit `LOOP_COMPLETE` before exiting. Without it, the orchestration loop will not advance to the next task.

## Event
Publishes: `LOOP_COMPLETE`
