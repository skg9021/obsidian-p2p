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
PROGRESS_FILE="$PHASE_DIR/progress.md"
PRD_FILE="$PHASE_DIR/PRD.md"
AGENTS_FILE="AGENTS.md"

if [ ! -f "$TASKS_FILE" ]; then
    echo "Error: $TASKS_FILE not found"
    exit 1
fi

if [ ! -f "$PROGRESS_FILE" ]; then
    echo "Creating $PROGRESS_FILE from $TASKS_FILE..."
    node ralph-helper.mjs init-progress "$TASKS_FILE" "$PROGRESS_FILE"
fi

# Capture the current branch at start
CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD)
echo "🚀 Starting Ralph Loop for $PHASE_DIR (Limit: $MAX_TASKS tasks, Model: $MODEL)"
echo "📍 Current Branch (All commits will be direct): $CURRENT_BRANCH"

while [ $ITERATION -lt $MAX_TASKS ]; do
    # Get the next task (honors dependencies)
    TASK_JSON=$(node ralph-helper.mjs get-next "$TASKS_FILE" "$PROGRESS_FILE")
    if [ $? -ne 0 ]; then
        echo "✅ All non-blocked tasks complete or no tasks found."
        break
    fi

    TASK_ID=$(echo "$TASK_JSON" | jq -r '.id')
    TASK_NAME=$(echo "$TASK_JSON" | jq -r '.name')
    TASK_SPEC=$(echo "$TASK_JSON" | jq -r '.spec')
    
    echo "------------------------------------------------"
    echo "🎯 NEXT TASK: [#$TASK_ID] $TASK_NAME"
    echo "------------------------------------------------"

    # Assemble context
    AGENTS_CTX=$(cat "$AGENTS_FILE")
    PRD_CTX=$(cat "$PRD_FILE")

    PROMPT="System Rules:
$AGENTS_CTX

Phase PRD:
$PRD_CTX

Your current specific mission is to implement this vertical slice:
$TASK_SPEC

Available Tools Context:
- Environment: Linux
- Ripgrep (rg) is AVAILABLE and preferred for searching.
- File operations: write_file, replace_file_content, read_file are available.
- TDD Skill: ./.agents/skills/tdd/SKILL.md

Instructions:
1. First, summarize your plan and reasoning for this task. ALWAYS do this before calling any tools.
2. Follow the Test-Driven Development (TDD) process defined in .agents/skills/tdd/SKILL.md.
3. Mark the task (and its subtasks as you complete them) as [/] or [x] in $PROGRESS_FILE.
4. Once implementation is finished and tests pass, write a detailed, meaningful git commit message (following Conventional Commits) to a file named .ralph_commit_msg. Include a brief summary of changes in the body if the task was complex.
5. MARK the task as [x] in $PROGRESS_FILE ONLY AFTER writing the commit message.
6. IMPORTANT: DO NOT attempt multiple tasks in one session. EXIT immediately after marking the current task as [x].
7. If you hit a blocker you cannot solve, explain why and DO NOT mark it as [x]."

    # Clean up any old commit message
    rm -f .ralph_commit_msg

    # Run the agent via gemini-cli with logging and retry logic
    LOG_FILE=".ralph_logs/task_$TASK_ID.log"
    mkdir -p .ralph_logs
    echo ">>> Capturing trace in $LOG_FILE"
    
    ATTEMPT=1
    MAX_ATTEMPTS=5
    RETRY_DELAY=10
    
    while [ $ATTEMPT -le $MAX_ATTEMPTS ]; do
        # Run gemini command
        gemini --model "$MODEL" --prompt "$PROMPT" --approval-mode yolo --raw-output --accept-raw-output-risk 2>&1 | tee "$LOG_FILE"
        
        # Check for 429 or other fatal errors in log
        if grep -q "status: 429" "$LOG_FILE" || grep -q "Too Many Requests" "$LOG_FILE" || grep -q "RESOURCE_EXHAUSTED" "$LOG_FILE"; then
            echo "⚠️  Rate limit (429) detected. Retrying in ${RETRY_DELAY}s... (Attempt $ATTEMPT/$MAX_ATTEMPTS)"
            sleep $RETRY_DELAY
            RETRY_DELAY=$((RETRY_DELAY * 2))
            ATTEMPT=$((ATTEMPT + 1))
        else
            # Not a 429, break the retry loop
            break
        fi
    done

    # Verify success
    node ralph-helper.mjs verify "$TASKS_FILE" "$PROGRESS_FILE" "$TASK_ID"
    if [ $? -eq 0 ]; then
        echo "✅ Task #$TASK_ID completed and verified."
        
        # User Review
        git add .
        echo ""
        echo "🔍 CHANGES TO REVIEW:"
        git diff --cached --stat
        if [ -f .ralph_commit_msg ]; then
            echo ""
            echo "📝 PROPOSED COMMIT MESSAGE:"
            cat .ralph_commit_msg
            echo "--------------------------"
        fi
        
        read -p "Press 'y' to commit and push, any other key to abort: " -n 1 -r
        echo
        if [[ ! $REPLY =~ ^[Yy]$ ]]; then
            echo "❌ Commit aborted by user."
            exit 1
        fi

        # Automated Git Commit
        echo "💾 Committing changes for Task #$TASK_ID..."
        if [ -f .ralph_commit_msg ]; then
            git commit -F .ralph_commit_msg
            rm .ralph_commit_msg
        else
            git commit -m "feat: complete task #$TASK_ID - $TASK_NAME"
        fi
        
        # Push changes
        echo "🔄 Pushing changes to origin $CURRENT_BRANCH..."
        git push origin "$CURRENT_BRANCH"
    else
        echo "⚠️ Task #$TASK_ID was not marked as [x]. The loop will stop for review."
        exit 1
    fi

    ITERATION=$((ITERATION + 1))

    if [ $ITERATION -lt $MAX_TASKS ]; then
        echo ""
        read -p "Press [Enter] to proceed to the next task, or Ctrl+C to stop... "
    fi
done

echo "🏁 Loop finished after $ITERATION tasks."
