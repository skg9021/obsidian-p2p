import type { Plugin } from 'obsidian';
import {
  attachStatusBar,
  formatByteSize,
  formatStatusBarText,
  formatStorageUsage,
  isStorageWarning,
} from '../../src/adapters/obsidian/status-bar';
import { BackupStatusObservable, createInitialBackupStatus } from '../../src/core/sync/diagnostics';
import type { DownloadQueueState, SyncCore } from '../../src/core/sync-core';

const IDLE_QUEUE: DownloadQueueState = { active: 0, total: 0, completed: 0, running: false };
const ACTIVE_QUEUE: DownloadQueueState = { active: 1, total: 3, completed: 1, running: true };

describe('formatStatusBarText', () => {
  it('prioritizes syncHaltedReason="removed" over readOnlyReason and all other states', () => {
    const status = createInitialBackupStatus({
      syncHaltedReason: 'removed',
      readOnlyReason: 'Unsupported format version',
      pending: 5,
      oldestPendingAt: 1_000,
      lastError: 'some error',
      lastConfirmedUploadAt: 5_000,
    });
    expect(formatStatusBarText(status, ACTIVE_QUEUE, 1_000_000, true)).toEqual({
      text: 'Removed from vault',
      isWarning: true,
    });
  });

  it('prioritizes syncHaltedReason="auth-denied" over readOnlyReason and all other states', () => {
    const status = createInitialBackupStatus({
      syncHaltedReason: 'auth-denied',
      readOnlyReason: 'Unsupported format version',
      pending: 2,
      lastError: 'HTTP 403',
    });
    expect(formatStatusBarText(status, ACTIVE_QUEUE, 1_000_000, true)).toEqual({
      text: 'Bucket access denied',
      isWarning: true,
    });
  });

  it('falls back to readOnlyReason, downloads, pending, error, and backed-up states when not halted', () => {
    expect(
      formatStatusBarText(
        createInitialBackupStatus({ readOnlyReason: 'Newer vault format', pending: 4, lastError: 'err' }),
        ACTIVE_QUEUE,
        100_000,
        true,
      ),
    ).toEqual({ text: 'Read-only: update the plugin', isWarning: true });

    expect(
      formatStatusBarText(createInitialBackupStatus({ pending: 1 }), ACTIVE_QUEUE, 100_000, true),
    ).toEqual({ text: 'Downloading 2 files', isWarning: false });

    expect(
      formatStatusBarText(
        createInitialBackupStatus({ pending: 2, oldestPendingAt: 0 }),
        IDLE_QUEUE,
        11 * 60 * 1000,
        true,
      ),
    ).toEqual({ text: '⚠ 2 changes not backed up', isWarning: true });

    expect(
      formatStatusBarText(createInitialBackupStatus({ lastError: 'timeout' }), IDLE_QUEUE, 100_000, true),
    ).toEqual({ text: 'Sync error (click for details)', isWarning: true });

    expect(
      formatStatusBarText(
        createInitialBackupStatus({ lastConfirmedUploadAt: 70_000 }),
        IDLE_QUEUE,
        100_000,
        true,
      ),
    ).toEqual({ text: 'Backed up 30 s ago', isWarning: false });

    expect(formatStatusBarText(createInitialBackupStatus(), IDLE_QUEUE, 100_000, true)).toEqual({
      text: 'Sync ready',
      isWarning: false,
    });
  });

  it('places storage warnings below syncHaltedReason and readOnlyReason, and above normal status', () => {
    const highStorage = { bytes: 7_500_000_000, quotaBytes: 10_000_000_000, at: 50_000 };
    const truncatedStorage = {
      bytes: 1_200_000_000,
      quotaBytes: 10_000_000_000,
      at: 50_000,
      truncated: true,
    };
    const normalStorage = { bytes: 7_499_999_999, quotaBytes: 10_000_000_000, at: 50_000 };

    // syncHaltedReason beats storage warning
    expect(
      formatStatusBarText(
        createInitialBackupStatus({ syncHaltedReason: 'removed', storage: highStorage }),
        ACTIVE_QUEUE,
        100_000,
        true,
      ),
    ).toEqual({ text: 'Removed from vault', isWarning: true });

    expect(
      formatStatusBarText(
        createInitialBackupStatus({ syncHaltedReason: 'auth-denied', storage: truncatedStorage }),
        ACTIVE_QUEUE,
        100_000,
        true,
      ),
    ).toEqual({ text: 'Bucket access denied', isWarning: true });

    // readOnlyReason beats storage warning
    expect(
      formatStatusBarText(
        createInitialBackupStatus({ readOnlyReason: 'Newer vault format', storage: highStorage }),
        ACTIVE_QUEUE,
        100_000,
        true,
      ),
    ).toEqual({ text: 'Read-only: update the plugin', isWarning: true });

    // Storage warning (>= 75%) beats downloads, overdue pending, errors, and backed-up status
    expect(
      formatStatusBarText(
        createInitialBackupStatus({
          storage: highStorage,
          pending: 3,
          oldestPendingAt: 0,
          lastError: 'timeout',
          lastConfirmedUploadAt: 70_000,
        }),
        ACTIVE_QUEUE,
        11 * 60 * 1000,
        true,
      ),
    ).toEqual({ text: '⚠ Storage: 7.5 GB of 10 GB', isWarning: true });

    // Truncated storage warning beats normal status even below 75%
    expect(
      formatStatusBarText(
        createInitialBackupStatus({ storage: truncatedStorage, lastConfirmedUploadAt: 70_000 }),
        IDLE_QUEUE,
        100_000,
        true,
      ),
    ).toEqual({ text: '⚠ Storage: 1.2 GB of 10 GB (truncated)', isWarning: true });

    // Below 75% and not truncated falls through to normal status
    expect(
      formatStatusBarText(
        createInitialBackupStatus({ storage: normalStorage, lastConfirmedUploadAt: 70_000 }),
        IDLE_QUEUE,
        100_000,
        true,
      ),
    ).toEqual({ text: 'Backed up 30 s ago', isWarning: false });
  });
});

describe('storage formatting and warning helpers', () => {
  it('formats SI byte sizes and storage usage strings cleanly', () => {
    expect(formatByteSize(0)).toBe('0 B');
    expect(formatByteSize(-10)).toBe('0 B');
    expect(formatByteSize(999)).toBe('999 B');
    expect(formatByteSize(1_000)).toBe('1 KB');
    expect(formatByteSize(999_990)).toBe('1 MB');
    expect(formatByteSize(1_200_000_000)).toBe('1.2 GB');
    expect(formatByteSize(10_000_000_000)).toBe('10 GB');
    expect(
      formatStorageUsage({ bytes: 1_200_000_000, quotaBytes: 10_000_000_000, at: 1 }),
    ).toBe('1.2 GB of 10 GB');
    expect(
      formatStorageUsage({ bytes: 1_200_000_000, quotaBytes: 10_000_000_000, at: 1, truncated: true }),
    ).toBe('1.2 GB of 10 GB (truncated)');
  });

  it('triggers storage warning at >= 75% or when truncated', () => {
    expect(isStorageWarning(null)).toBe(false);
    expect(isStorageWarning(undefined)).toBe(false);
    expect(isStorageWarning({ bytes: 0, quotaBytes: 0, at: 1 })).toBe(false);
    expect(isStorageWarning({ bytes: 7_499_999_999, quotaBytes: 10_000_000_000, at: 1 })).toBe(false);
    expect(isStorageWarning({ bytes: 7_500_000_000, quotaBytes: 10_000_000_000, at: 1 })).toBe(true);
    expect(isStorageWarning({ bytes: 100, quotaBytes: 10_000_000_000, at: 1, truncated: true })).toBe(true);
  });
});

describe('attachStatusBar', () => {
  it('renders halted status text, warning class, and title tooltip', () => {
    const attrs = new Map<string, string>();
    const classes = new Set<string>();
    let text = '';
    const el = {
      style: {} as Record<string, string>,
      addClass: (c: string) => classes.add(c),
      toggleClass: (c: string, force: boolean) => (force ? classes.add(c) : classes.delete(c)),
      setText: (t: string) => {
        text = t;
      },
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      remove: jest.fn(),
    };

    const plugin = { addStatusBarItem: () => el } as unknown as Plugin;
    const status$ = new BackupStatusObservable();
    const core = {
      status$,
      queue$: {
        get: () => IDLE_QUEUE,
        subscribe: (fn: (q: DownloadQueueState) => void) => {
          fn(IDLE_QUEUE);
          return () => undefined;
        },
      },
    } as unknown as SyncCore;

    const controller = attachStatusBar(plugin, core, jest.fn(), () => true);
    expect(text).toBe('Sync ready');
    expect(classes.has('p2p-sync-status-warning')).toBe(false);

    status$.update({ syncHaltedReason: 'removed', readOnlyReason: 'ignored' });
    expect(text).toBe('Removed from vault');
    expect(classes.has('p2p-sync-status-warning')).toBe(true);
    expect(attrs.get('title')).toBe('You were removed from this vault');

    status$.update({ syncHaltedReason: 'auth-denied' });
    expect(text).toBe('Bucket access denied');
    expect(classes.has('p2p-sync-status-warning')).toBe(true);
    expect(attrs.get('title')).toBe('Bucket access denied');

    status$.update({ syncHaltedReason: undefined });
    expect(text).toBe('Read-only: update the plugin');
    expect(attrs.get('title')).toBe('ignored');

    status$.update({
      readOnlyReason: undefined,
      storage: { bytes: 8_000_000_000, quotaBytes: 10_000_000_000, at: 100 },
    });
    expect(text).toBe('⚠ Storage: 8 GB of 10 GB');
    expect(classes.has('p2p-sync-status-warning')).toBe(true);
    expect(attrs.get('title')).toBe('Bucket storage warning: 8 GB of 10 GB');

    status$.update({
      storage: { bytes: 1_200_000_000, quotaBytes: 10_000_000_000, at: 200 },
    });
    expect(text).toBe('Sync ready');
    expect(classes.has('p2p-sync-status-warning')).toBe(false);

    controller.destroy();
    expect(el.remove).toHaveBeenCalledTimes(1);
  });
});
