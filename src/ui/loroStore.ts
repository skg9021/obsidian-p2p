import { writable, type Writable } from 'svelte/store';
import type { CollatedSession, HistoryItem } from '../core/history/history-types';
import { createInitialBackupStatus, type BackupStatus } from '../core/sync/diagnostics';
import type { DownloadQueueState } from '../core/sync-core';

export type { CollatedSession, HistoryItem };

export interface LoroState {
  lastUpdate: number;
  history: CollatedSession[];
  historyTitle: string;
  currentPath: string | null;
  currentDocId: string | null;
}

export const loroState: Writable<LoroState> = writable({
  lastUpdate: Date.now(),
  history: [],
  historyTitle: 'Vault History',
  currentPath: null,
  currentDocId: null,
});

export const syncStatus: Writable<BackupStatus> = writable(createInitialBackupStatus());

export const downloadQueue: Writable<DownloadQueueState> = writable({
  active: 0,
  total: 0,
  completed: 0,
  running: false,
});

export function updateLoroState(patch: Partial<LoroState>): void {
  loroState.update((s) => ({ ...s, ...patch }));
}
