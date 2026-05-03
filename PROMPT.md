# Orchestration Trigger
Target: `.ralph/tasks/03-architecture-refactor/03-trystero-refactor/`
Trigger: `start`

## Goal
Implement the multiplexed network transport layer as defined in the target phase.

## Loop Instructions
1. **Planner**: Pick the next pending task from the `Target` directory. Handle retries and termination.
2. **Builder**: Implement using `tdd` skill (Red-Green-Refactor). Emit `build.done` when finished.
3. **Reviewer**: Verify against `AGENTS.md` and the spec. Approve or request changes.
4. **Documenter**: Sync `docs/` with implementation.
5. **Finalizer**: Verify acceptance criteria, stage changes with `git add`, and hand off to Committer.
6. **Committer**: Final verification, commit, update task to `completed`, and close the loop iteration.

## Termination
The loop ends when ALL tasks in the Target directory reach `completed` or `blocked` status. The Committer hat emits the completion signal after each successful commit. The Planner emits it when no actionable tasks remain.
