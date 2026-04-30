#!/bin/bash

PHASE_DIR=$1
MAX_TASKS=${2:-20}
ITERATION=0
MODEL="gemini-3-flash-preview"

if [ -z "$PHASE_DIR" ]; then
    echo "Usage: ./ralph.sh <phase_dir> [max_tasks]"
    exit 1
fi

TASKS_FILE="$PHASE_DIR/tasks.md"
PRD_FILE="$PHASE_DIR/PRD.md"
AGENTS_FILE="AGENTS.md"

if [ ! -f "$TASKS_FILE" ]; then
    echo "Error: $TASKS_FILE not found"
    exit 1
fi

# Capture the base branch at start
MAIN_BRANCH=$(git rev-parse --abbrev-ref HEAD)
echo "🚀 Starting Ralph Loop for $PHASE_DIR (Limit: $MAX_TASKS tasks, Model: $MODEL)"
echo "📍 Base Branch (Merging target): $MAIN_BRANCH"

while [ $ITERATION -lt $MAX_TASKS ]; do
    # Get the next task (honors dependencies)
    TASK_JSON=$(node ralph-helper.mjs get-next "$TASKS_FILE")
    if [ $? -ne 0 ]; then
        echo "✅ All non-blocked tasks complete or no tasks found."
        break
    fi

    TASK_ID=$(echo "$TASK_JSON" | jq -r '.id')
    TASK_NAME=$(echo "$TASK_JSON" | jq -r '.name')
    TASK_SPEC=$(echo "$TASK_JSON" | jq -r '.spec')
    
    # Create a meaningful branch name slug
    TASK_SLUG=$(echo "$TASK_NAME" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9]/-/g' | sed 's/--*/-/g' | sed 's/^-//;s/-$//')
    BRANCH_NAME="task/issue-$TASK_ID-$TASK_SLUG"

    echo "------------------------------------------------"
    echo "🎯 NEXT TASK: [#$TASK_ID] $TASK_NAME"
    echo "🌿 Branch: $BRANCH_NAME (Merging into $MAIN_BRANCH)"
    echo "------------------------------------------------"

    # Git Workflow: Ensure we start from the base branch
    git checkout "$MAIN_BRANCH"
    
    # Create or reset task branch
    git checkout -B "$BRANCH_NAME"

    # Assemble context
    AGENTS_CTX=$(cat "$AGENTS_FILE")
    PRD_CTX=$(cat "$PRD_FILE")

    PROMPT="System Rules:
$AGENTS_CTX

Phase PRD:
$PRD_CTX

Your current specific mission is to implement this vertical slice:
$TASK_SPEC

Instructions:
1. First, summarize your plan and reasoning for this task.
2. Follow the Test-Driven Development (TDD) process defined in .agents/skills/tdd/SKILL.md.
3. Mark the task as [/] in $TASKS_FILE before you start work.
4. You are currently on branch $BRANCH_NAME.
5. Once implementation is finished and tests pass, commit your changes and mark the task as [x] in $TASKS_FILE.
6. If you hit a blocker you cannot solve, explain why and DO NOT mark it as [x]."

    # Run the agent via gemini-cli with logging
    LOG_FILE=".ralph_logs/task_$TASK_ID.log"
    mkdir -p .ralph_logs
    echo ">>> Capturing trace in $LOG_FILE"
    gemini --model "$MODEL" --prompt "$PROMPT" --approval-mode auto_edit --raw-output 2>&1 | tee "$LOG_FILE"

    # Verify success
    node ralph-helper.mjs verify "$TASKS_FILE" "$TASK_ID"
    if [ $? -eq 0 ]; then
        echo "✅ Task #$TASK_ID completed and verified."
        
        # Git Workflow: Merge and Push
        echo "🔄 Merging $BRANCH_NAME into $MAIN_BRANCH..."
        git checkout "$MAIN_BRANCH"
        git merge "$BRANCH_NAME" --no-edit
        git push origin "$MAIN_BRANCH"
        
        # Cleanup
        git branch -d "$BRANCH_NAME"
    else
        echo "⚠️ Task #$TASK_ID was not marked as [x]. The loop will stop for review."
        # Stay on the task branch for inspection
        exit 1
    fi

    ITERATION=$((ITERATION + 1))

    if [ $ITERATION -lt $MAX_TASKS ]; then
        echo ""
        read -p "Press [Enter] to proceed to the next task, or Ctrl+C to stop... "
    fi
done

echo "🏁 Loop finished after $ITERATION tasks."
