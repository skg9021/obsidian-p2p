# Orchestration Trigger
Target: `.ralph/tasks/03-architecture-refactor/03-trystero-refactor/`
Trigger: `start`

## Goal
Implement the multiplexed network transport layer as defined in the target phase.

## Loop Instructions
1. **Planner**: Pick the next pending task from the `Target` directory.
2. **Builder**: Implement using `tdd` skill (Red-Green-Refactor).
3. **Reviewer**: Verify against `AGENTS.md` and the spec.
4. **Documenter**: Sync `docs/` with implementation.
5. **Finalizer**: Update task status and commit.

LOOP_COMPLETE
