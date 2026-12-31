import type { Plugin } from 'obsidian';
import type { BackupStatus, BackupStorageUsage } from '../../core/sync/diagnostics';
import type { DownloadQueueState, SyncCore } from '../../core/sync-core';

const TEN_MINUTES_MS = 10 * 60 * 1000;
const REFRESH_TICK_MS = 15_000;
const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

export const STORAGE_WARNING_RATIO = 0.75;

export function isStorageWarning(storage: BackupStorageUsage | null | undefined): boolean {
  if (!storage) {
    return false;
  }
  if (storage.truncated) {
    return true;
  }
  return storage.quotaBytes > 0 && storage.bytes >= storage.quotaBytes * STORAGE_WARNING_RATIO;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  let value = Math.round(bytes);
  let unitIdx = 0;
  while (value >= 1_000 && unitIdx < BYTE_UNITS.length - 1) {
    value /= 1_000;
    unitIdx += 1;
  }
  if (unitIdx === 0) {
    return `${value} B`;
  }
  let rounded = Number(value.toFixed(1));
  if (rounded >= 1_000 && unitIdx < BYTE_UNITS.length - 1) {
    rounded /= 1_000;
    unitIdx += 1;
  }
  return `${rounded.toFixed(1).replace(/\.0$/, '')} ${BYTE_UNITS[unitIdx]}`;
}

export function formatStorageUsage(storage: BackupStorageUsage): string {
  const used = formatByteSize(storage.bytes);
  const base =
    storage.quotaBytes > 0 ? `${used} of ${formatByteSize(storage.quotaBytes)}` : used;
  return storage.truncated ? `${base} (truncated)` : base;
}

export function formatRelativeAge(timestamp: number, now: number = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (diffSec < 60) {
    return `${diffSec} s ago`;
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin} m ago`;
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) {
    return `${diffHr} h ago`;
  }
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays} d ago`;
}

export function formatStatusBarText(
  status: BackupStatus,
  queue: DownloadQueueState,
  now: number = Date.now(),
  isOnline = true,
): { text: string; isWarning: boolean } {
  if (status.syncHaltedReason === 'removed') {
    return { text: 'Removed from vault', isWarning: true };
  }

  if (status.syncHaltedReason === 'auth-denied') {
    return { text: 'Bucket access denied', isWarning: true };
  }

  if (status.readOnlyReason) {
    return { text: 'Read-only: update the plugin', isWarning: true };
  }

  if (status.storage && isStorageWarning(status.storage)) {
    return {
      text: `⚠ Storage: ${formatStorageUsage(status.storage)}`,
      isWarning: true,
    };
  }

  if (queue.running && queue.total > queue.completed) {
    const remaining = queue.total - queue.completed;
    return {
      text: `Downloading ${remaining} ${remaining === 1 ? 'file' : 'files'}`,
      isWarning: false,
    };
  }

  if (status.pending > 0) {
    const overdue =
      isOnline &&
      status.oldestPendingAt !== null &&
      now - status.oldestPendingAt > TEN_MINUTES_MS;
    const label = `${status.pending} ${status.pending === 1 ? 'change' : 'changes'} not backed up`;
    return {
      text: overdue ? `⚠ ${label}` : label,
      isWarning: overdue,
    };
  }

  if (status.lastError) {
    return { text: 'Sync error (click for details)', isWarning: true };
  }

  if (status.lastConfirmedUploadAt !== null) {
    return {
      text: `Backed up ${formatRelativeAge(status.lastConfirmedUploadAt, now)}`,
      isWarning: false,
    };
  }

  return { text: 'Sync ready', isWarning: false };
}

export interface StatusBarController {
  destroy(): void;
}

/**
 * Renders `SyncCore.status$` and `SyncCore.queue$` in the Obsidian status bar.
 * Clicking opens the Sync tab in the sidebar.
 */
export function attachStatusBar(
  plugin: Plugin,
  core: SyncCore,
  onOpenSyncTab: () => void,
  isOnline: () => boolean = () => (typeof navigator !== 'undefined' ? navigator.onLine : true),
): StatusBarController {
  const el = plugin.addStatusBarItem();
  el.addClass('p2p-sync-status-bar');
  el.style.cursor = 'pointer';
  el.setAttribute('aria-label', 'Open Sync panel');

  let latestStatus: BackupStatus = core.status$.get();
  let latestQueue: DownloadQueueState = core.queue$.get();

  const render = (): void => {
    const { text, isWarning } = formatStatusBarText(
      latestStatus,
      latestQueue,
      Date.now(),
      isOnline(),
    );
    el.setText(text);
    el.toggleClass('p2p-sync-status-warning', isWarning);
    if (latestStatus.syncHaltedReason === 'removed') {
      el.setAttribute('title', 'You were removed from this vault');
    } else if (latestStatus.syncHaltedReason === 'auth-denied') {
      el.setAttribute('title', 'Bucket access denied');
    } else if (latestStatus.readOnlyReason) {
      el.setAttribute('title', latestStatus.readOnlyReason);
    } else if (latestStatus.storage && isStorageWarning(latestStatus.storage)) {
      el.setAttribute('title', `Bucket storage warning: ${formatStorageUsage(latestStatus.storage)}`);
    } else if (latestStatus.lastError) {
      el.setAttribute('title', latestStatus.lastError);
    } else {
      el.setAttribute('title', 'Click to open Sync panel');
    }
  };

  const handleClick = (): void => {
    onOpenSyncTab();
  };
  el.addEventListener('click', handleClick);

  const unsubStatus = core.status$.subscribe((s) => {
    latestStatus = s;
    render();
  });
  const unsubQueue = core.queue$.subscribe((q) => {
    latestQueue = q;
    render();
  });

  const tickInterval = setInterval(render, REFRESH_TICK_MS);
  render();

  return {
    destroy(): void {
      clearInterval(tickInterval);
      unsubStatus();
      unsubQueue();
      el.removeEventListener('click', handleClick);
      el.remove();
    },
  };
}
