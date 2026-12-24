import type { Frontiers, OpId } from 'loro-crdt';
import type { DevicePlatform } from './device-names';

export interface HistoryItem {
  peerId: string;
  peerName: string;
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
}

export interface CollatedSession {
  id: string;
  timestamp: number;
  label: string;
  isCollapsed: boolean;
  editors: CollatedEditor[];
  nestedEdits: HistoryItem[];
}
