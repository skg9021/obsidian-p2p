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

## Resumption & State
Ralph automatically tracks progress in `state.json` within your current phase directory. If the process is interrupted, running `./ralph.sh` again will automatically resume from the last incomplete stage of the active task.
