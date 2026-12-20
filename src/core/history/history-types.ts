import type { Frontiers, OpId } from 'loro-crdt';

export interface HistoryItem {
  peerId: string;
  peerName: string;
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
}

export interface CollatedSession {
  id: string;
  timestamp: number;
  label: string;
  isCollapsed: boolean;
  editors: CollatedEditor[];
  nestedEdits: HistoryItem[];
}
