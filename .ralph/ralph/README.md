# Ralph Orchestration System

Welcome to the Hat-based orchestration system for the Obsidian P2P project. This system coordinates multiple AI agents (Hats) to complete complex software engineering tasks through continuous iteration and review.

## Core Concepts

### Hats (Personas)
A **Hat** defines *who* an agent is. It sets the identity, tone, and primary objective. 
- **Implementer**: Focuses on writing code and passing tests.
- **Reviewer**: Focuses on quality control and security.
- **Documenter**: Focuses on maintaining clear and accurate documentation.

### Skills
A **Skill** defines *how* to perform a task. Skills are modular instructions (stored in `.agents/skills/`) that can be equipped by any Hat. For example, a `Reviewer` Hat might equip the `gsd-code-review` skill to gain specialized knowledge on security auditing.

## Workflow Configuration (`workflow.json`)

The entire orchestration pipeline is data-driven. You can find the configuration in `.ralph/workflow.json`.

### DSL Reference
Each stage in the `stages` array supports the following fields:

| Field | Type | Description |
| :--- | :--- | :--- |
| `id` | string | Unique ID for the stage. |
| `persona` | string | Name of the persona markdown file (in `.ralph/personas/`). |
| `model` | string | (Optional) Model override for this stage (e.g., `gemini-3.1-pro`). |
| `skills` | string[] | (Optional) List of skill IDs to inject into the prompt. |
| `loop_back_to` | string | (Optional) The stage ID to return to if the success condition fails. |
| `max_iterations`| number | (Optional) Max attempts for the loop (default: 3). |
| `success_condition_file` | string | (Optional) The JSON file to check for success. |
| `success_condition_key` | string | (Optional) The JSON key to inspect in the file. |
| `success_condition_value` | string | (Optional) The expected value for success (e.g., `"APPROVED"`). |

### Example
```json
{
  "id": "review",
  "persona": "Reviewer",
  "model": "gemini-3.1-pro",
  "skills": ["gsd-code-review"],
  "loop_back_to": "implement",
  "success_condition_file": "ralph_review.json",
  "success_condition_key": "status",
  "success_condition_value": "APPROVED"
}
```

## Adding a New Stage

To add a new stage (e.g., a "Security Auditor"):
1. Create a persona file: `.ralph/personas/security_auditor.md`.
2. Open `.ralph/workflow.json`.
3. Add a new object to the `stages` array referencing your new persona and any required skills.

## Resumption & State Management

Ralph uses a dual-state system to ensure robustness and transparency.

### 1. The Source of Truth (`tasks.md`)
The primary source of truth for the project is the `tasks.md` file located in the phase directory (e.g., `.planning/milestone_3/phase_3/tasks.md`). 

Each slice header is followed by a `Status:` field:
- **`Status: Todo`**: The task is pending.
- **`Status: In-progress`**: Ralph is currently executing AI stages for this task.
- **`Status: Done`**: The task is completed, verified, and committed.

**Manual Control**:
- **Short-circuiting**: If Ralph is stuck on a stage (e.g., Documentation) but you are happy with the work, you can manually change the status to `Done` in `tasks.md`. Ralph will detect this on the next run, clear its internal state, and move to the next task.
- **Resetting**: If a task reaches its `max_iterations` limit (e.g., 3/3) and exits, you can manually fix the issue and restart Ralph. If the status is still `In-progress`, Ralph will reset the internal iteration counter to 1 to give the agents a fresh start with your fix.

### 2. Internal Runtime State (`state.json`)
Ralph maintains a volatile internal state in `.ralph/.run/<phase-name>/state.json`. This tracks the current `stage` and `iteration`. This state is automatically cleared whenever a task transitions to `Done` in the source of truth.

### 3. Visual Progress (`progress.md`)
The `progress.md` file is an automatically generated visual summary. It is mirrored from `tasks.md` on every run. **Never edit `progress.md` directly**, as your changes will be overwritten by the next Ralph execution.

## Execution

To start or resume the orchestration loop:
```bash
./ralph.sh <phase_directory>
```
Example:
```bash
./ralph.sh .planning/milestone_3/phase_3
```
