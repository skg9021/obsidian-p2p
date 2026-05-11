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

        // Sort items by timestamp ascending (oldest first) for stable IDs
        const sortedItems = [...items].sort((a, b) => a.timestamp - b.timestamp);
        
        const sessions: CollatedSession[] = [];
        let currentSession: CollatedSession | null = null;

        for (const item of sortedItems) {
            if (!currentSession || this.shouldStartNewSession(currentSession, item)) {
                currentSession = {
                    // ID is based on the first item encountered (now the oldest)
                    id: `session-${item.peerId}-${item.lamport}`,
                    timestamp: item.timestamp,
                    label: this.formatLabel(item.timestamp),
                    isCollapsed: true,
                    editors: [],
                    nestedEdits: []
                };
                sessions.push(currentSession);
            }

            currentSession.nestedEdits.push(item);
            this.addEditorIfMissing(currentSession, item);
        }

        // Post-process: newest sessions first, and newest items first within sessions
        return sessions.reverse().map(session => {
            // Sort nested edits newest first for UI display
            session.nestedEdits.sort((a, b) => b.timestamp - a.timestamp);
            
            // The session's primary timestamp and label should reflect the NEWEST item
            const newestItem = session.nestedEdits[0];
            session.timestamp = newestItem.timestamp;
            session.label = this.formatLabel(newestItem.timestamp);
            
            return session;
        });
    }

    private static shouldStartNewSession(session: CollatedSession, item: HistoryItem): boolean {
        // Since we process oldest to newest, 'session.nestedEdits' is currently ascending.
        // The last item in the list is the most recent one we added to this session.
        const lastItem = session.nestedEdits[session.nestedEdits.length - 1];
        
        // item is newer than lastItem
        const timeSinceSessionStart = item.timestamp - session.timestamp;
        const timeSinceLastItem = item.timestamp - lastItem.timestamp;

        return timeSinceLastItem > this.IDLE_WINDOW || timeSinceSessionStart > this.ACTIVE_WINDOW;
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
