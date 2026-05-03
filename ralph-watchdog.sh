#!/bin/bash

# Ralph Watchdog - Detects stalls in the orchestration loop
# Usage: ./ralph-watchdog.sh [threshold_minutes]

THRESHOLD=${1:-5}
EVENTS_DIR=".ralph"
LATEST_EVENTS=$(ls -t $EVENTS_DIR/events-*.jsonl 2>/dev/null | head -n 1)

if [ -z "$LATEST_EVENTS" ]; then
    echo "No events file found in $EVENTS_DIR"
    exit 1
fi

echo "Monitoring $LATEST_EVENTS (threshold: ${THRESHOLD}m)"

while true; do
    MOD_TIME=$(stat -c %Y "$LATEST_EVENTS")
    CUR_TIME=$(date +%s)
    DIFF=$((CUR_TIME - MOD_TIME))
    DIFF_MIN=$((DIFF / 60))

    if [ $DIFF_MIN -ge $THRESHOLD ]; then
        echo " [31m[STALL DETECTED] [0m No activity for $DIFF_MIN minutes in $LATEST_EVENTS"
        # Potential: Send notification via Telegram if configured
    else
        echo -ne "Last activity: $DIFF_MIN minutes ago\r"
    fi
    sleep 30
done
