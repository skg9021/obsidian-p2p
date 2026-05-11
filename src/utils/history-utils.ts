/**
 * Shared utilities for history display and collation
 */

/**
 * Generates initials from a name (e.g. "John Doe" -> "JD")
 */
export function getInitials(name: string): string {
  if (!name) return '??';
  const parts = name.split(/[\s-]+/).filter(p => p.length > 0);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

/**
 * Generates a consistent hex color from a string ID
 */
export function getColor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = id.charCodeAt(i) + ((hash << 5) - hash);
  }
  const c = (hash & 0x00FFFFFF).toString(16).toUpperCase();
  return '#' + '00000'.slice(0, 6 - c.length) + c;
}

/**
 * Formats a timestamp into a human-readable time string
 */
export function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * Generates a unique key for a history item based on peerId and lamport
 */
export function getHistoryKey(item: { peerId: string; lamport: number }): string {
  return `${item.peerId}-${item.lamport}`;
}
