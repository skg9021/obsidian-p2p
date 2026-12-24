import * as loro from 'loro-crdt';
import { App, Notice, Platform, Plugin } from 'obsidian';
import {
  attachFileExplorerBadges,
  type FileExplorerBadgesController,
} from './adapters/obsidian/file-explorer-badges';
import { LocalSecureStore } from './adapters/obsidian/local-secure-store';
import { ObsidianFileSystem } from './adapters/obsidian/obsidian-filesystem';
import { ObsidianVaultWatcher } from './adapters/obsidian/obsidian-vault-watcher';
import { attachOpenHooks, type OpenHooksController } from './adapters/obsidian/open-hooks';
import { attachStatusBar, type StatusBarController } from './adapters/obsidian/status-bar';
import { IndexedDBLocalStore } from './adapters/storage/indexed-db.provider';
import { S3ObjectStore } from './adapters/storage/s3-object-store';
import { HistoryService } from './core/history/history.service';
import type { Clock, PlatformEnv, Random } from './core/ports';
import { LogBuffer } from './core/sync/diagnostics';
import { createSyncCore, type HistoryProvider, type SyncCore } from './core/sync-core';
import { hasCompleteS3Settings, type P2PSettings } from './settings-types';
import { downloadQueue, syncStatus } from './ui/loroStore';
import { attachLogBuffer, logger } from './utils/logger';

interface NavigatorWithConnection extends Navigator {
  connection?: {
    type?: string;
  };
}

function createPlatformEnv(): PlatformEnv {
  return {
    isOnline(): boolean {
      if (typeof navigator === 'undefined') {
        return true;
      }
      return navigator.onLine !== false;
    },
    isWifiOrDesktop(): boolean {
      if (Platform.isDesktop) {
        return true;
      }
      if (typeof navigator === 'undefined') {
        return true;
      }
      const conn = (navigator as NavigatorWithConnection).connection;
      if (!conn || !conn.type) {
        return true;
      }
      return conn.type !== 'cellular';
    },
  };
}

function createClock(): Clock {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

function createRandom(): Random {
  return {
    bytes: (n: number) => {
      const buf = new Uint8Array(n);
      crypto.getRandomValues(buf);
      return buf;
    },
  };
}

export interface BootstrapperCallbacks {
  onOpenSyncTab: () => void;
  onRefreshHistory: () => void;
}

/**
 * Composition root wiring Obsidian/browser ports into `createSyncCore`.
 */
export class P2PBootstrapper {
  private core: SyncCore | null = null;
  private historyService: HistoryService | null = null;
  private localStore: IndexedDBLocalStore | null = null;
  private objectStore: S3ObjectStore | null = null;
  private watcher: ObsidianVaultWatcher | null = null;
  private openHooks: OpenHooksController | null = null;
  private fileExplorerBadges: FileExplorerBadgesController | null = null;
  private statusBar: StatusBarController | null = null;
  private unsubscribers: Array<() => void> = [];

  constructor(
    private readonly app: App,
    private readonly plugin: Plugin,
    private readonly callbacks: BootstrapperCallbacks,
  ) {}

  getSyncCore(): SyncCore | null {
    return this.core;
  }

  getHistoryService(): HistoryService | null {
    return this.historyService;
  }

  async start(settings: P2PSettings): Promise<void> {
    await this.destroy();

    if (!hasCompleteS3Settings(settings)) {
      logger.info('[Bootstrapper] Bucket settings incomplete; sync core idle.');
      return;
    }

    const loroWithInit = loro as unknown as { initLoro?: () => Promise<void> };
    if (typeof loroWithInit.initLoro === 'function') {
      await loroWithInit.initLoro();
    }

    const clock = createClock();
    const random = createRandom();
    const platform = createPlatformEnv();
    const logBuffer = new LogBuffer({ clock });
    attachLogBuffer(logBuffer);

    const localStore = new IndexedDBLocalStore(settings.vaultId || 'default');
    await localStore.initialize();
    this.localStore = localStore;

    const objectStore = new S3ObjectStore({
      endpoint: settings.s3Endpoint,
      region: settings.s3Region || 'us-east-1',
      bucket: settings.s3BucketName,
      accessKeyId: settings.s3AccessKeyId,
      secretAccessKey: settings.s3SecretAccessKey,
    });
    this.objectStore = objectStore;

    const disk = new ObsidianFileSystem(this.app);
    const secureStore = new LocalSecureStore(this.app, settings.vaultId || 'default');
    const watcher = new ObsidianVaultWatcher(this.app);
    this.watcher = watcher;

    let historySvc: HistoryService | null = null;
    const historyProvider: HistoryProvider = {
      getHistory: async (docId) => (historySvc ? historySvc.getNoteHistory(docId) : []),
      revert: async (docId, frontier) => {
        if (historySvc) {
          await historySvc.revert(docId, frontier);
        }
      },
    };

    const core = createSyncCore({
      ports: {
        objectStore,
        localStore,
        disk,
        secureStore,
        platform,
        editor: watcher,
        clock,
        random,
        logger,
      },
      vaultId: settings.vaultId,
      settings: {
        pollIntervalSeconds: settings.pollIntervalSeconds,
        maxLruNoteDocs: settings.maxLruNoteDocs,
        keepFullCopy: settings.keepFullCopy,
        pluginVersion: this.plugin.manifest.version,
        deviceName: settings.deviceName,
        devicePlatform: Platform.isMobile ? 'mobile' : 'desktop',
      },
      logBuffer,
      historyProvider,
    });

    historySvc = new HistoryService({
      noteStore: core.noteStore,
      vault: core.vault,
      logger,
    });

    this.core = core;
    this.historyService = historySvc;

    watcher.onBatch((events) => core.onDiskBatch(events));
    watcher.start();

    const fileExplorerBadges = attachFileExplorerBadges(this.app, core);
    this.fileExplorerBadges = fileExplorerBadges;

    this.openHooks = attachOpenHooks(this.app, core, {
      onFetchStart: (path) => fileExplorerBadges.markFetching(path),
      onFetchEnd: (path) => fileExplorerBadges.unmarkFetching(path),
    });
    this.statusBar = attachStatusBar(
      this.plugin,
      core,
      this.callbacks.onOpenSyncTab,
      () => platform.isOnline(),
    );

    this.unsubscribers.push(
      core.status$.subscribe((status) => syncStatus.set(status)),
      core.queue$.subscribe((queue) => downloadQueue.set(queue)),
      core.notices$.subscribe((notice) => {
        new Notice(notice.message);
        this.callbacks.onRefreshHistory();
      }),
      core.remoteChanged$.subscribe(() => {
        this.callbacks.onRefreshHistory();
      }),
    );

    await core.start();
    this.fileExplorerBadges.refresh();
    this.callbacks.onRefreshHistory();
    logger.info('[Bootstrapper] SyncCore started', {
      deviceId: core.deviceId,
      vaultId: core.vaultId,
    });
  }

  async destroy(): Promise<void> {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers = [];

    if (this.openHooks) {
      this.openHooks.destroy();
      this.openHooks = null;
    }

    if (this.fileExplorerBadges) {
      this.fileExplorerBadges.destroy();
      this.fileExplorerBadges = null;
    }

    if (this.statusBar) {
      this.statusBar.destroy();
      this.statusBar = null;
    }

    if (this.watcher) {
      this.watcher.destroy();
      this.watcher = null;
    }

    if (this.core) {
      try {
        await this.core.onAppBackground();
      } catch (err) {
        logger.warn('[Bootstrapper] onAppBackground error during shutdown', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      try {
        await this.core.stop();
      } catch (err) {
        logger.warn('[Bootstrapper] stop error during shutdown', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      this.core = null;
    }

    this.historyService = null;

    if (this.objectStore) {
      this.objectStore.destroy();
      this.objectStore = null;
    }

    if (this.localStore) {
      this.localStore.destroy();
      this.localStore = null;
    }

    attachLogBuffer(null);
  }
}
