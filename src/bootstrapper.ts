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
import { type BucketCredential, loadBucketCredential, saveBucketCredential } from './core/members/crypto';
import { type BucketMetadata, type Clock, type ObjectStore, ObjectStoreError, type PlatformEnv, type Random } from './core/ports';
import { LogBuffer } from './core/sync/diagnostics';
import { type BucketCheckResult, computeBucketWarnings, createSyncCore, type HistoryProvider, type SyncCore } from './core/sync-core';
import type { P2PSettings } from './settings-types';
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

export interface BucketAddress { endpoint: string; region: string; bucket: string; }

/** Runs a read-only bucket check against `store` without requiring a `vaultId`. */
export async function checkBucketWithStore(store: ObjectStore, vaultId = ''): Promise<BucketCheckResult> {
  const errors: string[] = [];
  let list: 'pass' | 'fail' = 'pass';
  const prefix = vaultId.trim() ? `${vaultId.trim()}/` : '';
  try {
    await store.list(prefix, { max: 1 });
  } catch (err) {
    list = 'fail';
    const status = err instanceof ObjectStoreError ? err.status : undefined;
    errors.push(`list failed${status !== undefined ? ` (HTTP ${status})` : ''}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let metadata: BucketMetadata = { versioning: 'unknown', lifecycle: 'unknown', hiddenVersionDays: null };
  try {
    metadata = await store.getBucketMetadata(prefix || undefined);
  } catch (err) {
    logger.debug('getBucketMetadata failed during checkBucketWithConfig', { error: err instanceof Error ? err.message : String(err) });
  }
  return {
    ok: list === 'pass', list, get: 'skipped', vaultJson: 'skipped', conditionalPut: 'unknown',
    metadata, warnings: computeBucketWarnings(metadata), errors,
  };
}

/** Checks bucket connectivity and lifecycle using a transient `S3ObjectStore`. */
export async function checkBucketWithConfig(address: BucketAddress, credential: BucketCredential, vaultId = ''): Promise<BucketCheckResult> {
  const store = new S3ObjectStore({
    endpoint: address.endpoint.trim(), region: address.region.trim() || 'us-east-1',
    bucket: address.bucket.trim(), accessKeyId: credential.accessKeyId.trim(), secretAccessKey: credential.secretAccessKey.trim(),
  });
  try { return await checkBucketWithStore(store, vaultId); } finally { store.destroy(); }
}

export function saveBucketCredentialForVault(app: App, vaultId: string, credential: BucketCredential): void {
  const id = vaultId.trim();
  if (!id) throw new Error('Cannot save bucket credentials before a vault ID is set.');
  const accessKeyId = credential.accessKeyId.trim();
  const secretAccessKey = credential.secretAccessKey.trim();
  if (!accessKeyId || !secretAccessKey) throw new Error('Access key ID and secret access key are required.');
  saveBucketCredential(new LocalSecureStore(app, id), { accessKeyId, secretAccessKey });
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

  checkBucketWithConfig(address: BucketAddress, credential: BucketCredential, vaultId = ''): Promise<BucketCheckResult> {
    return checkBucketWithConfig(address, credential, vaultId);
  }

  async saveBucketCredentialsAndReconnect(settings: P2PSettings, credential: BucketCredential): Promise<void> {
    saveBucketCredentialForVault(this.app, settings.vaultId, credential);
    await this.start(settings);
  }

  async start(settings: P2PSettings): Promise<void> {
    await this.destroy();

    const vaultId = settings.vaultId.trim();
    const endpoint = settings.s3Endpoint.trim();
    const bucket = settings.s3BucketName.trim();
    if (!vaultId || !endpoint || !bucket) {
      logger.info('[Bootstrapper] Bucket address or vaultId incomplete; sync core idle.');
      return;
    }

    const secureStore = new LocalSecureStore(this.app, vaultId);
    const credential = loadBucketCredential(secureStore);
    if (!credential) {
      logger.info('[Bootstrapper] Bucket credentials missing from LocalSecureStore; sync core idle.');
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

    const localStore = new IndexedDBLocalStore(vaultId);
    await localStore.initialize();
    this.localStore = localStore;

    const objectStore = new S3ObjectStore({
      endpoint,
      region: settings.s3Region.trim() || 'us-east-1',
      bucket,
      accessKeyId: credential.accessKeyId,
      secretAccessKey: credential.secretAccessKey,
    });
    this.objectStore = objectStore;

    const disk = new ObsidianFileSystem(this.app);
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
      vaultId,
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
