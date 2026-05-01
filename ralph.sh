#!/bin/bash
# Ralph V2 Wrapper
# Delegates orchestration to the modular Node.js engine in .ralph/

PHASE_DIR=$1
MAX_TASKS=${2:-20}
WORKFLOW_FILE=$3

if [ -z "$PHASE_DIR" ]; then
    echo "Usage: ./ralph.sh <phase_dir> [max_tasks] [workflow_file]"
    exit 1
fi

node .ralph/main.mjs "$PHASE_DIR" "$MAX_TASKS" "$WORKFLOW_FILE"
