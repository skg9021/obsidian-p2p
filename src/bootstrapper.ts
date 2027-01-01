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
import { generateNatureDeviceName } from './core/history/device-names';
import { HistoryService } from './core/history/history.service';
import { type BucketCredential, loadBucketCredential, saveBucketCredential, SECURE_KEY_BUCKET_CREDENTIAL } from './core/members/crypto';
import { META_GENESIS_HASH_KEY } from './core/members/log';
import { decodeQrPayload, encodeQrPayload, type InviteQrPayload, type PendingJoinRequest, type RelinkQrPayload, type SubmitJoinRequestResult } from './core/members/service';
import { type BucketMetadata, type Clock, type ObjectStore, ObjectStoreError, type PlatformEnv, type Random } from './core/ports';
import { LogBuffer } from './core/sync/diagnostics';
import { type BucketCheckResult, computeBucketWarnings, createSyncCore, generateVaultId, type HistoryProvider, type SyncCore } from './core/sync-core';
import type { P2PSettings } from './settings-types';
import { downloadQueue, quarantineEntries, syncStatus, syncWarnings } from './ui/loroStore';
import { ApprovalModal, type RecoverOwnerInput } from './ui/members/modals';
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
export interface CreateVaultSetupInput { address: BucketAddress; credential: BucketCredential; displayName: string; deviceName: string; recoveryPublicKey?: Uint8Array; }
interface PreparedCore { core: SyncCore; localStore: IndexedDBLocalStore; platform: PlatformEnv; watcher: ObsidianVaultWatcher; }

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
  private seenJoinInviteIds = new Set<string>();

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

  private resolveDeviceName(deviceName: string | undefined, settings: P2PSettings): string {
    return deviceName?.trim() || settings.deviceName.trim() || generateNatureDeviceName(Platform.isMobile ? 'mobile' : 'desktop');
  }

  private async readPinnedGenesisHash(vaultId: string): Promise<string | null> {
    const id = vaultId.trim();
    if (!id) return null;
    if (this.core && this.core.vaultId === id) {
      const fromState = this.core.members.state()?.genesisHash;
      if (fromState) return fromState;
      if (this.localStore) {
        const stored = await this.localStore.get<string>('meta', META_GENESIS_HASH_KEY);
        return typeof stored === 'string' && stored.length > 0 ? stored : null;
      }
    }
    const store = new IndexedDBLocalStore(id);
    try {
      await store.initialize();
      const stored = await store.get<string>('meta', META_GENESIS_HASH_KEY);
      return typeof stored === 'string' && stored.length > 0 ? stored : null;
    } finally { store.destroy(); }
  }

  private showJoinRequestNotice(core: SyncCore, req: PendingJoinRequest): void {
    const openModal = (): void => {
      if (this.core !== core) return;
      new ApprovalModal(this.app, {
        request: req,
        onApprove: async () => { await core.members.approve(req.inviteId); new Notice(`Approved ${req.deviceName} (${req.displayName}).`); },
        onReject: async () => { await core.members.reject(req.inviteId); new Notice(`Rejected join request from ${req.deviceName}.`); },
      }).open();
    };
    const text = `${req.deviceName} (${req.displayName}) wants to join as ${req.role}. Click to review.`;
    if (typeof document === 'undefined') { new Notice(text); return; }
    const frag = document.createDocumentFragment();
    const el = document.createElement('div');
    el.style.cursor = 'pointer';
    el.textContent = text;
    frag.appendChild(el);
    const notice = new Notice(frag, 0);
    el.addEventListener('click', () => { if (typeof notice.hide === 'function') notice.hide(); openModal(); });
  }

  private async runVaultSetup<T>(
    settings: P2PSettings, saveSettings: () => Promise<void>,
    next: { vaultId: string; address: BucketAddress; credential: BucketCredential; deviceName?: string },
    setup: (prepared: PreparedCore) => Promise<T>,
  ): Promise<T> {
    const prev = { vaultId: settings.vaultId, s3Endpoint: settings.s3Endpoint, s3Region: settings.s3Region, s3BucketName: settings.s3BucketName, deviceName: settings.deviceName };
    const prevVaultId = prev.vaultId.trim(), nextVaultId = next.vaultId.trim();
    const prevCred = prevVaultId ? loadBucketCredential(new LocalSecureStore(this.app, prevVaultId)) : null;
    settings.vaultId = nextVaultId;
    settings.s3Endpoint = next.address.endpoint.trim();
    settings.s3Region = next.address.region.trim() || 'us-east-1';
    settings.s3BucketName = next.address.bucket.trim();
    if (next.deviceName?.trim()) settings.deviceName = next.deviceName.trim();
    await saveSettings();
    saveBucketCredentialForVault(this.app, nextVaultId, next.credential);
    try {
      const prepared = await this.prepareCore(settings);
      if (!prepared) throw new Error('Sync engine could not be initialized.');
      const result = await setup(prepared);
      await this.activateCore(prepared);
      return result;
    } catch (err) {
      await this.destroy();
      Object.assign(settings, prev);
      await saveSettings();
      if (prevVaultId && prevCred && nextVaultId === prevVaultId) saveBucketCredential(new LocalSecureStore(this.app, prevVaultId), prevCred);
      else if (nextVaultId) new LocalSecureStore(this.app, nextVaultId).delete(SECURE_KEY_BUCKET_CREDENTIAL);
      if (prevVaultId) { try { await this.start(settings); } catch { /* ignore rollback restart error */ } }
      throw err;
    }
  }

  async createVaultWithSetup(settings: P2PSettings, saveSettings: () => Promise<void>, input: CreateVaultSetupInput): Promise<{ vaultId: string; genesisHash: string }> {
    const vaultId = generateVaultId(createRandom()), deviceName = this.resolveDeviceName(input.deviceName, settings);
    const { genesisHash } = await this.runVaultSetup(
      settings, saveSettings, { vaultId, address: input.address, credential: input.credential, deviceName },
      ({ core }) => core.members.createVault({ displayName: input.displayName, deviceName, ...(input.recoveryPublicKey ? { recoveryPublicKey: input.recoveryPublicKey } : {}) }),
    );
    return { vaultId, genesisHash };
  }

  async joinWithInviteQr(settings: P2PSettings, saveSettings: () => Promise<void>, qrPayload: string | InviteQrPayload, deviceName?: string): Promise<SubmitJoinRequestResult> {
    const raw = typeof qrPayload === 'string' ? qrPayload.trim() : encodeQrPayload(qrPayload);
    const decoded = decodeQrPayload(raw);
    if (decoded.type !== 'invite') throw new Error('Expected an invite QR code.');
    const resolvedDeviceName = this.resolveDeviceName(deviceName, settings);
    return this.runVaultSetup(
      settings, saveSettings,
      { vaultId: decoded.vaultId, address: { endpoint: decoded.s3Endpoint, region: decoded.s3Region, bucket: decoded.s3BucketName }, credential: { accessKeyId: decoded.accessKeyId, secretAccessKey: decoded.secretAccessKey }, deviceName: resolvedDeviceName },
      ({ core }) => core.members.submitJoinRequest(raw, resolvedDeviceName),
    );
  }

  async applyRelinkQr(settings: P2PSettings, saveSettings: () => Promise<void>, qrPayload: string | RelinkQrPayload, reinitialize?: () => Promise<void>): Promise<void> {
    const raw = typeof qrPayload === 'string' ? qrPayload.trim() : encodeQrPayload(qrPayload);
    const decoded = decodeQrPayload(raw);
    if (decoded.type !== 'relink') throw new Error('Expected a re-link QR code.');
    const targetHash = decoded.genesisHash.trim().toLowerCase(), currentVaultId = settings.vaultId.trim();
    const pinnedCurrent = currentVaultId && currentVaultId !== decoded.vaultId ? await this.readPinnedGenesisHash(currentVaultId) : null;
    if (pinnedCurrent && pinnedCurrent.toLowerCase() !== targetHash) throw new Error('Re-link code belongs to a different vault (genesisHash mismatch).');
    const pinnedTarget = await this.readPinnedGenesisHash(decoded.vaultId);
    if (pinnedTarget && pinnedTarget.toLowerCase() !== targetHash) throw new Error('Re-link code genesisHash does not match the pinned vault.');
    Object.assign(settings, { vaultId: decoded.vaultId, s3Endpoint: decoded.s3Endpoint, s3Region: decoded.s3Region, s3BucketName: decoded.s3BucketName });
    await saveSettings();
    saveBucketCredentialForVault(this.app, decoded.vaultId, { accessKeyId: decoded.accessKeyId, secretAccessKey: decoded.secretAccessKey });
    await (reinitialize ? reinitialize() : this.start(settings));
  }

  async recoverOwnerWithSetup(settings: P2PSettings, saveSettings: () => Promise<void>, input: RecoverOwnerInput, deviceName?: string): Promise<void> {
    const resolvedDeviceName = this.resolveDeviceName(deviceName, settings), normalizedGenesis = input.genesisHash.trim().toLowerCase();
    await this.runVaultSetup(
      settings, saveSettings,
      { vaultId: input.vaultId, address: input.address, credential: input.credential, deviceName: resolvedDeviceName },
      async ({ core, localStore }) => {
        const existing = await localStore.get<string>('meta', META_GENESIS_HASH_KEY);
        if (typeof existing === 'string' && existing.length > 0 && existing.toLowerCase() !== normalizedGenesis) {
          throw new Error('Pinned genesisHash does not match recovery genesisHash.');
        }
        const pinnedFresh = !existing;
        if (pinnedFresh) await localStore.put('meta', META_GENESIS_HASH_KEY, normalizedGenesis);
        try { await core.members.recoverOwner({ code: input.code, displayName: input.displayName, deviceName: resolvedDeviceName }); }
        catch (err) { if (pinnedFresh) await localStore.delete('meta', META_GENESIS_HASH_KEY); throw err; }
      },
    );
  }

  async start(settings: P2PSettings): Promise<void> {
    const prepared = await this.prepareCore(settings);
    if (prepared) await this.activateCore(prepared);
  }

  private async prepareCore(settings: P2PSettings): Promise<PreparedCore | null> {
    await this.destroy();

    const vaultId = settings.vaultId.trim();
    const endpoint = settings.s3Endpoint.trim();
    const region = settings.s3Region.trim() || 'us-east-1';
    const bucket = settings.s3BucketName.trim();
    if (!vaultId || !endpoint || !bucket) {
      logger.info('[Bootstrapper] Bucket address or vaultId incomplete; sync core idle.');
      return null;
    }

    const secureStore = new LocalSecureStore(this.app, vaultId);
    const credential = loadBucketCredential(secureStore);
    if (!credential) {
      logger.info('[Bootstrapper] Bucket credentials missing from LocalSecureStore; sync core idle.');
      return null;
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
      region,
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
      bucketAddress: { endpoint, region, bucket },
      gcGraceDays: settings.gcGraceDays,
      gcIntervalDays: settings.gcIntervalDays,
      storageQuotaGb: settings.storageQuotaGb,
      settings: {
        pollIntervalSeconds: settings.pollIntervalSeconds,
        maxLruNoteDocs: settings.maxLruNoteDocs,
        keepFullCopy: settings.keepFullCopy,
        pluginVersion: this.plugin.manifest.version,
        deviceName: settings.deviceName,
        devicePlatform: Platform.isMobile ? 'mobile' : 'desktop',
        gcGraceDays: settings.gcGraceDays,
        gcIntervalDays: settings.gcIntervalDays,
        storageQuotaGb: settings.storageQuotaGb,
      },
      logBuffer,
      historyProvider,
    });

    historySvc = new HistoryService({
      noteStore: core.noteStore,
      vault: core.vault,
      logger,
      resolveAuthor: (peer) => core.resolveAuthor(peer),
    });

    this.core = core;
    this.historyService = historySvc;
    return { core, localStore, platform, watcher };
  }

  private async activateCore({ core, platform, watcher }: PreparedCore): Promise<void> {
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
      core.quarantine$.subscribe((entries) => quarantineEntries?.set(entries)),
      core.warnings$.subscribe((warnings) => syncWarnings?.set(warnings)),
      core.members.joinRequests$.subscribe((requests) => {
        for (const req of requests) {
          if (this.seenJoinInviteIds.has(req.inviteId)) continue;
          this.seenJoinInviteIds.add(req.inviteId);
          this.showJoinRequestNotice(core, req);
        }
      }),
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
    this.seenJoinInviteIds.clear();
    quarantineEntries?.set([]);
    syncWarnings?.set([]);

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
