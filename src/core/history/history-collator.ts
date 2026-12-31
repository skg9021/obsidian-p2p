import type { CollatedEditor, CollatedSession, HistoryItem } from './history-types';
import { getColor, getInitials } from './history-utils';

export type { CollatedEditor, CollatedSession, HistoryItem };

export class HistoryCollator {
  private static readonly ACTIVE_WINDOW = 10 * 60 * 1000; // 10 minutes
  private static readonly IDLE_WINDOW = 2 * 60 * 1000; // 2 minutes

  static collate(items: HistoryItem[]): CollatedSession[] {
    if (!items || items.length === 0) {
      return [];
    }

    // 1. Sort items chronologically (oldest first) to build sessions naturally
    const sortedItems = [...items].sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
      if (a.lamport !== b.lamport) return a.lamport - b.lamport;
      return a.peerId.localeCompare(b.peerId);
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

      const isUntimedBoundary =
        (!Number.isFinite(lastInGroup.timestamp) || lastInGroup.timestamp <= 0) !==
        (!Number.isFinite(item.timestamp) || item.timestamp <= 0);
      const timeSinceStart = item.timestamp - firstInGroup.timestamp;
      const timeSinceLast = item.timestamp - lastInGroup.timestamp;

      if (
        isUntimedBoundary ||
        timeSinceLast > this.IDLE_WINDOW ||
        timeSinceStart > this.ACTIVE_WINDOW
      ) {
        rawSessions.push(currentGroup);
        currentGroup = [item];
      } else {
        currentGroup.push(item);
      }
    }
    if (currentGroup.length > 0) {
      rawSessions.push(currentGroup);
    }

    // 2. Transform groups into CollatedSessions with stable IDs (Lamport leader)
    const sessions = rawSessions.map((group) => {
      const leader = group.reduce(
        (prev, curr) =>
          curr.lamport < prev.lamport ||
          (curr.lamport === prev.lamport && curr.peerId < prev.peerId)
            ? curr
            : prev,
        group[0],
      );

      const session: CollatedSession = {
        id: `session-${leader.peerId}-${leader.lamport}`,
        timestamp: group[group.length - 1].timestamp,
        label: this.formatLabel(group[group.length - 1].timestamp),
        isCollapsed: true,
        editors: [],
        nestedEdits: [...group].sort(
          (a, b) => b.timestamp - a.timestamp || b.lamport - a.lamport,
        ),
      };

      for (const item of group) {
        this.addEditorIfMissing(session, item);
      }

      return session;
    });

    // 3. Return reverse chronological (newest sessions first)
    return sessions.sort(
      (a, b) =>
        b.timestamp - a.timestamp ||
        (b.nestedEdits[0]?.lamport ?? 0) - (a.nestedEdits[0]?.lamport ?? 0),
    );
  }

  private static addEditorIfMissing(session: CollatedSession, item: HistoryItem): void {
    const member = item.author?.kind === 'member' ? item.author : null;
    const personId = member?.personId;
    const key = personId ?? item.peerId;
    if (!session.editors.some((e) => (e.personId ?? e.id) === key)) {
      session.editors.push({
        id: key,
        name: item.peerName,
        initials: getInitials(member ? member.displayName : item.peerName),
        color: getColor(key),
        ...(item.peerPlatform ? { platform: item.peerPlatform } : {}),
        ...(personId ? { personId } : {}),
        ...(member ? { removed: member.removed } : {}),
      });
    }
  }

  private static formatLabel(timestamp: number): string {
    if (!Number.isFinite(timestamp) || timestamp <= 0) {
      return 'Initial version';
    }
    const date = new Date(timestamp);
    return date.toLocaleString([], {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
}
