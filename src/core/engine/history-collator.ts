import { HistoryItem } from '../../ui/loroStore';
import { getInitials, getColor } from '../../utils/history-utils';

export interface CollatedEditor {
    id: string;
    name: string;
    initials: string;
    color: string;
}

export interface CollatedSession {
    id: string;
    timestamp: number;
    label: string;
    isCollapsed: boolean;
    editors: CollatedEditor[];
    nestedEdits: HistoryItem[];
}

export class HistoryCollator {
    private static ACTIVE_WINDOW = 10 * 60 * 1000; // 10 minutes
    private static IDLE_WINDOW = 2 * 60 * 1000;   // 2 minutes

    static collate(items: HistoryItem[]): CollatedSession[] {
        if (!items || items.length === 0) return [];

        // 1. Sort items chronologically (oldest first) to build sessions naturally
        const sortedItems = [...items].sort((a, b) => {
            if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
            return a.lamport - b.lamport;
        });
        
        const rawSessions: HistoryItem[][] = [];
        let currentGroup: HistoryItem[] = [];

        for (const item of sortedItems) {
            if (currentGroup.length === 0) {
                currentGroup.push(item);
                continue;
            }

            const firstInGroup = currentGroup[0];
            const lastInGroup = currentGroup[currentGroup.length - 1];
            
            const timeSinceStart = item.timestamp - firstInGroup.timestamp;
            const timeSinceLast = item.timestamp - lastInGroup.timestamp;

            if (timeSinceLast > this.IDLE_WINDOW || timeSinceStart > this.ACTIVE_WINDOW) {
                rawSessions.push(currentGroup);
                currentGroup = [item];
            } else {
                currentGroup.push(item);
            }
        }
        if (currentGroup.length > 0) rawSessions.push(currentGroup);

        // 2. Transform groups into CollatedSessions with Stable IDs (Lamport Leader)
        const sessions = rawSessions.map(group => {
            // The "Leader" is the item with the absolute lowest lamport in the group
            // (Since sortedItems was timestamp+lamport ASC, the leader is likely group[0], 
            // but we re-check for absolute stability).
            const leader = group.reduce((prev, curr) => 
                (curr.lamport < prev.lamport) ? curr : prev
            , group[0]);

            const session: CollatedSession = {
                id: `session-${leader.peerId}-${leader.lamport}`,
                timestamp: group[group.length - 1].timestamp, // End time for sorting
                label: this.formatLabel(group[group.length - 1].timestamp),
                isCollapsed: true,
                editors: [],
                nestedEdits: [...group].sort((a, b) => b.timestamp - a.timestamp || b.lamport - a.lamport)
            };

            for (const item of group) {
                this.addEditorIfMissing(session, item);
            }

            return session;
        });

        // 3. Return reverse chronological (newest sessions first)
        return sessions.sort((a, b) => b.timestamp - a.timestamp);
    }


    private static addEditorIfMissing(session: CollatedSession, item: HistoryItem) {
        if (!session.editors.find(e => e.id === item.peerId)) {
            session.editors.push({
                id: item.peerId,
                name: item.peerName,
                initials: getInitials(item.peerName),
                color: getColor(item.peerId)
            });
        }
    }

    private static formatLabel(timestamp: number): string {
        const date = new Date(timestamp);
        return date.toLocaleString([], { 
            day: 'numeric', 
            month: 'short', 
            hour: '2-digit', 
            minute: '2-digit' 
        });
    }
}
