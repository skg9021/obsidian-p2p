import type { Frontiers, OpId } from 'loro-crdt';
import type { DevicePlatform } from './device-names';

export type HistoryAuthor =
  | { kind: 'member'; personId: string; displayName: string; deviceName: string; removed: boolean }
  | { kind: 'initial' }
  | { kind: 'unknown' };

export function formatHistoryAuthor(author: HistoryAuthor): string {
  if (author.kind === 'member') return `${author.displayName} (${author.deviceName})`;
  return author.kind === 'initial' ? 'Initial content' : 'Unknown device';
}

export interface HistoryItem {
  peerId: string;
  peerName: string;
  author: HistoryAuthor;
  peerPlatform?: DevicePlatform;
  timestamp: number;
  message: string;
  lamport: number;
  frontiers: Frontiers;
  deps: OpId[];
}

export interface CollatedEditor {
  id: string;
  name: string;
  initials: string;
  color: string;
  platform?: DevicePlatform;
  personId?: string;
  removed?: boolean;
}

export interface CollatedSession {
  id: string;
  timestamp: number;
  label: string;
  isCollapsed: boolean;
  editors: CollatedEditor[];
  nestedEdits: HistoryItem[];
}
