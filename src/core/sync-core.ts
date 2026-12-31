import { OpId } from 'loro-crdt';
import { BaseRecord, DiskBridge, DiskEvent } from './bridge/disk-bridge';
import { VaultFilter } from './bridge/vault-filter';
import type { DevicePlatform } from './history/device-names';
import { NoteStore } from './model/note-store';
import { ComputedView, computeView } from './model/tree-view';
import { VaultModel } from './model/vault-model';
import {
  BucketMetadata,
  Clock,
  DiskPort,
  EditorPort,
  LocalStore,
  Logger,
  ObjectStore,
  ObjectStoreError,
  PlatformEnv,
  Random,
  SecureStore,
} from './ports';
import { DeviceIdentity, loadOrCreate } from './sync/device-identity';
import { BackupStatus, BackupStatusObservable, LogBuffer } from './sync/diagnostics';
import {
  FORMAT_VERSION,
  VAULT_DOC_ID,
  base32Encode,
  blobKey,
  vaultJsonKey,
} from './sync/envelope';
import { Outbox } from './sync/outbox';
import {
  DEFAULT_POLL_INTERVAL_SECONDS,
  PollResult,
  Poller,
  RemoteChangedEvent,
} from './sync/poller';
import { META_CONDITIONAL_PUT_KEY, putCreateOnly } from './sync/store-utils';
import { UploadResult, Uploader } from './sync/uploader';
import { CompactionResult, Compactor, catchUpVault } from './sync/compactor';
import {
  ContentFetcher,
  DownloadQueueState,
  FreeUpSpaceResult,
} from './sync/content-fetcher';
import { BatchVerifier } from './sync/verifier';

const VAULT_SNAPSHOT_META_KEY = 'vault:snapshot';
const DEFAULT_PLUGIN_VERSION = '0.2.0';
const DEFAULT_LORO_VERSION = '1.21.1';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface ReadableObservable<T> {
  get(): T;
  subscribe(listener: (value: T) => void): () => void;
}

export interface EventObservable<T> {
  subscribe(listener: (value: T) => void): () => void;
}

export interface SyncNotice {
  kind:
    | 'restored'
    | 'merged-create'
    | 'placeholder-edit'
    | 'read-only'
    | 'invalid-batch'
    | 'upload-error'
    | 'poll-error'
    | 'offline-fetch'
    | 'fetch-error'
    | 'info';
  message: string;
  path?: string;
  docId?: string;
}

export type { CompactionResult, DownloadQueueState, FreeUpSpaceResult };

export interface VaultJson {
  formatVersion: number;
  vaultId: string;
  createdAt: number;
}

export interface CreateVaultResult {
  vaultId: string;
  createdAt: number;
  alreadyExisted: boolean;
}

export const MIN_HIDDEN_VERSION_DAYS = 30;

export interface BucketCheckResult {
  ok: boolean;
  list: 'pass' | 'fail';
  get: 'pass' | 'fail' | 'skipped';
  vaultJson: 'found' | 'missing' | 'invalid' | 'skipped';
  conditionalPut: 'supported' | 'fallback' | 'unknown';
  metadata: BucketMetadata;
  warnings: string[];
  errors: string[];
}

export function computeBucketWarnings(metadata: BucketMetadata): string[] {
  const warnings: string[] = [];
  if (metadata.versioning !== 'enabled') {
    warnings.push(
      `Bucket versioning is ${metadata.versioning}: overwritten or hidden files cannot be restored.`,
    );
  }
  if (metadata.hiddenVersionDays === null) {
    warnings.push(
      'No enabled lifecycle rule for hidden versions: deleted files will never free space.',
    );
  } else if (metadata.hiddenVersionDays < MIN_HIDDEN_VERSION_DAYS) {
    warnings.push(
      `Lifecycle rule purges hidden versions after ${metadata.hiddenVersionDays} day(s) (minimum recommended: ${MIN_HIDDEN_VERSION_DAYS} days).`,
    );
  }
  return warnings;
}

export interface SyncCorePorts {
  objectStore: ObjectStore;
  localStore: LocalStore;
  disk: DiskPort;
  secureStore: SecureStore;
  platform: PlatformEnv;
  editor: EditorPort;
  clock: Clock;
  random: Random;
  logger: Logger;
}

export interface SyncCoreSettings {
  pollIntervalSeconds?: number;
  maxLruNoteDocs?: number;
  keepFullCopy?: boolean;
  pluginVersion?: string;
  loroVersion?: string;
  idleUploadDelayMs?: number;
  maxUploadDelayMs?: number;
  discoveryIntervalMs?: number;
  deviceName?: string;
  devicePlatform?: DevicePlatform;
  /**
   * M2 default: when true (before M3 ContentFetcher is wired in), newly seen
   * remote notes are automatically marked fetched when their parts arrive in
   * polled batches. M3 Slice 11 sets this to false and uses ContentFetcher.
   */
  autoFetchOnPoll?: boolean;
}

export interface HistoryProvider {
  getHistory(docId: string): Promise<unknown[]>;
  revert(docId: string, frontier: OpId[]): Promise<void>;
}

export interface CreateSyncCoreOptions {
  ports: SyncCorePorts;
  vaultId: string;
  settings?: SyncCoreSettings;
  filter?: VaultFilter;
  logBuffer?: LogBuffer;
  historyProvider?: HistoryProvider;
}

export interface SyncCore {
  readonly deviceId: string;
  readonly peerId: string;
  readonly vaultId: string;
  readonly vault: VaultModel;
  readonly noteStore: NoteStore;
  readonly outbox: Outbox;
  readonly diskBridge: DiskBridge;
  readonly logBuffer: LogBuffer;
  readonly compactor: Compactor;
  readonly contentFetcher: ContentFetcher;

  readonly status$: ReadableObservable<BackupStatus>;
  readonly notices$: EventObservable<SyncNotice>;
  readonly remoteChanged$: EventObservable<RemoteChangedEvent>;
  readonly queue$: ReadableObservable<DownloadQueueState>;

  start(): Promise<void>;
  stop(): Promise<void>;
  createVault(explicitVaultId?: string): Promise<CreateVaultResult>;
  setDeviceProfile(name: string, platform: DevicePlatform): boolean;
  onAppBackground(): Promise<void>;
  onAppForeground(): Promise<void>;

  flushNow(): Promise<UploadResult>;
  pollNow(): Promise<PollResult>;
  compactNow(): Promise<CompactionResult>;
  onDiskChange(path: string): Promise<void>;
  onDiskBatch(events: DiskEvent[]): Promise<void>;
  getView(): ComputedView;

  // On-demand content fetcher, Keep full copy, and Free up space (M3)
  fetch(path: string): Promise<void>;
  freeUpSpace(paths: string[]): Promise<FreeUpSpaceResult>;
  setKeepFullCopy(enabled: boolean): void;

  checkBucket(): Promise<BucketCheckResult>;
  exportDiagnostics(redact?: boolean): Promise<string>;

  // Optional history/revert hooks for Slice 8/9
  history(path: string): Promise<unknown[]>;
  revert(path: string, frontier: OpId[]): Promise<void>;
}

/**
 * Generates a 128-bit RFC 4648 lowercase unpadded Base32 vault ID (26 chars).
 */
export function generateVaultId(random: Random): string {
  return base32Encode(random.bytes(16));
}

class SimpleEventEmitter<T> implements EventObservable<T> {
  private readonly listeners = new Set<(value: T) => void>();

  emit(value: T): void {
    for (const listener of this.listeners) {
      listener(value);
    }
  }

  subscribe(listener: (value: T) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

class SimpleReadableStore<T> implements ReadableObservable<T> {
  private value: T;
  private readonly listeners = new Set<(value: T) => void>();

  constructor(initial: T) {
    this.value = initial;
  }

  get(): T {
    return this.value;
  }

  set(next: T): void {
    this.value = next;
    for (const listener of this.listeners) {
      listener(this.value);
    }
  }

  subscribe(listener: (value: T) => void): () => void {
    this.listeners.add(listener);
    listener(this.value);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/**
 * Core composition root (Item 30).
 *
 * Wires `DeviceIdentity`, `VaultModel`, `NoteStore`, `DiskBridge`, `Outbox`,
 * `Uploader`, `BatchVerifier`, `Poller`, and `LogBuffer` with zero Obsidian or
 * Svelte dependencies.
 */
export function createSyncCore(options: CreateSyncCoreOptions): SyncCore {
  const { ports, settings = {} } = options;
  const pluginVersion = settings.pluginVersion ?? DEFAULT_PLUGIN_VERSION;
  const loroVersion = settings.loroVersion ?? DEFAULT_LORO_VERSION;
  const autoFetchOnPoll = settings.autoFetchOnPoll ?? (settings.keepFullCopy ?? true);

  let currentVaultId = options.vaultId;
  let keepFullCopy = settings.keepFullCopy ?? false;
  let currentDeviceName = settings.deviceName?.trim() ?? '';
  let currentDevicePlatform: DevicePlatform | undefined = settings.devicePlatform;
  let started = false;
  let currentView: ComputedView | undefined;
  let unsubVaultUpdates: (() => void) | null = null;

  const fetchedDocs = new Set<string>();
  const statusObservable = new BackupStatusObservable();
  const noticesEmitter = new SimpleEventEmitter<SyncNotice>();
  const remoteChangedEmitter = new SimpleEventEmitter<RemoteChangedEvent>();
  const queueStore = new SimpleReadableStore<DownloadQueueState>({
    active: 0,
    total: 0,
    completed: 0,
    running: false,
  });

  const logBuffer =
    options.logBuffer ??
    new LogBuffer({
      clock: ports.clock,
    });

  // Identity (recreated if createVault generates a fresh vaultId)
  const initialIdentityVaultId = currentVaultId.length > 0 ? currentVaultId : 'default';
  let identity: DeviceIdentity = loadOrCreate(
    ports.secureStore,
    initialIdentityVaultId,
    ports.random,
  );

  const outbox = new Outbox(ports.localStore, ports.clock);
  let vault = new VaultModel(identity.mainPeer);

  const verifier = new BatchVerifier({
    logger: ports.logger,
    clock: ports.clock,
    status: statusObservable,
    onNotice: (n) => noticesEmitter.emit({ kind: n.kind, message: n.message }),
  });

  let noteStore = createNoteStore(identity.mainPeer);
  let diskBridge = createDiskBridge(currentVaultId, identity.deviceId);
  let uploader = createUploader(currentVaultId, identity);
  let poller = createPoller(currentVaultId, identity.deviceId);
  let compactor = createCompactor(currentVaultId, identity);
  let contentFetcher = createContentFetcher(currentVaultId);

  function createNoteStore(mainPeer: bigint): NoteStore {
    return new NoteStore({
      localStore: ports.localStore,
      mainPeer,
      clock: ports.clock,
      maxLruNoteDocs: settings.maxLruNoteDocs,
      onLocalUpdate: ({ docId, bytes }) => {
        if (bytes.length === 0) {
          return;
        }
        void outbox.append({ docId, bytes }).then(() => {
          uploader.notifyLocalChange();
        });
      },
    });
  }

  function createDiskBridge(vId: string, devId: string): DiskBridge {
    return new DiskBridge({
      vaultId: vId,
      deviceId: devId,
      vault,
      noteStore,
      disk: ports.disk,
      localStore: ports.localStore,
      editor: ports.editor,
      random: ports.random,
      filter: options.filter,
      blobReader: async (blobHash: string) => {
        const cached = contentFetcher?.getCachedBlob(blobHash);
        if (cached !== null && cached !== undefined) {
          return cached;
        }
        if (!ports.platform.isOnline() || currentVaultId.length === 0) {
          return null;
        }
        return ports.objectStore.get(blobKey(currentVaultId, blobHash));
      },
      onStageBlob: async ({ blobHash, blobBytes }) => {
        await outbox.append({
          docId: VAULT_DOC_ID,
          bytes: new Uint8Array(0),
          blobHash,
          blobBytes,
        });
        uploader.notifyLocalChange();
      },
      onNotice: (n) =>
        noticesEmitter.emit({
          kind: n.kind,
          path: n.path,
          message: n.message,
        }),
      onFetched: (docId) => {
        fetchedDocs.add(docId);
      },
    });
  }

  function createUploader(vId: string, id: DeviceIdentity): Uploader {
    return new Uploader({
      vaultId: vId,
      identity: id,
      vault,
      outbox,
      objectStore: ports.objectStore,
      localStore: ports.localStore,
      platform: ports.platform,
      clock: ports.clock,
      logger: ports.logger,
      status: statusObservable,
      pluginVersion,
      loroVersion,
      idleDelayMs: settings.idleUploadDelayMs,
      maxDelayMs: settings.maxUploadDelayMs,
      isReadOnly: () => verifier.isReadOnly(),
      onBeforeOutboxRemove: async () => {
        await persistVaultSnapshot();
        await noteStore.flush();
        await compactor.recordBatches(1);
      },
      onNotice: (n) => noticesEmitter.emit({ kind: n.kind, message: n.message }),
    });
  }

  function createPoller(vId: string, devId: string): Poller {
    return new Poller({
      vaultId: vId,
      deviceId: devId,
      vault,
      noteStore,
      objectStore: ports.objectStore,
      localStore: ports.localStore,
      platform: ports.platform,
      clock: ports.clock,
      logger: ports.logger,
      status: statusObservable,
      verifier,
      isFetched: (docId) => {
        if (fetchedDocs.has(docId)) {
          return true;
        }
        if (autoFetchOnPoll) {
          fetchedDocs.add(docId);
          return true;
        }
        return false;
      },
      pollIntervalSeconds: settings.pollIntervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS,
      discoveryIntervalMs: settings.discoveryIntervalMs,
      onRemoteChanged: async (event) => {
        await persistVaultSnapshot();
        await noteStore.flush();
        await reconcileView(true);
        remoteChangedEmitter.emit(event);
        contentFetcher.enqueueUnfetched();
        await compactor.recordBatches(1);
        void compactor.maybeCompact().catch((err) => {
          ports.logger.warn('Background compaction failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      },
      onNotice: (n) => noticesEmitter.emit({ kind: n.kind, message: n.message }),
    });
  }

  function createCompactor(vId: string, id: DeviceIdentity): Compactor {
    return new Compactor({
      vaultId: vId,
      identity: id,
      vault,
      noteStore,
      outbox,
      objectStore: ports.objectStore,
      localStore: ports.localStore,
      platform: ports.platform,
      clock: ports.clock,
      logger: ports.logger,
      verifier,
      getFetchedDocs: () => fetchedDocs,
      pluginVersion,
      loroVersion,
    });
  }

  function createContentFetcher(vId: string): ContentFetcher {
    return new ContentFetcher({
      vaultId: vId,
      vault,
      noteStore,
      outbox,
      objectStore: ports.objectStore,
      localStore: ports.localStore,
      platform: ports.platform,
      logger: ports.logger,
      verifier,
      getFetchedDocs: () => fetchedDocs,
      markFetched: (docId) => {
        fetchedDocs.add(docId);
      },
      unmarkFetched: (docId) => {
        fetchedDocs.delete(docId);
      },
      onViewInvalidated: async () => {
        await reconcileView(false);
      },
      onQueueChange: (state) => {
        queueStore.set(state);
      },
      onNotice: (n) => {
        noticesEmitter.emit({
          kind: n.kind,
          docId: n.docId,
          path: n.path,
          message: n.message,
        });
      },
    });
  }

  function bindVaultLocalUpdates(): void {
    if (unsubVaultUpdates) {
      unsubVaultUpdates();
      unsubVaultUpdates = null;
    }
    unsubVaultUpdates = vault.subscribeLocalUpdates((bytes) => {
      if (bytes.length === 0) {
        return;
      }
      void outbox.append({ docId: VAULT_DOC_ID, bytes }).then(() => {
        uploader.notifyLocalChange();
      });
    });
  }

  async function persistVaultSnapshot(): Promise<void> {
    const snapshot = vault.export('snapshot');
    await ports.localStore.put('meta', VAULT_SNAPSHOT_META_KEY, snapshot);
  }

  async function loadFetchedDocsFromBases(): Promise<void> {
    const baseEntries = await ports.localStore.entries<BaseRecord>('bases');
    for (const [, base] of baseEntries) {
      if (!base.placeholder) {
        fetchedDocs.add(base.docId);
      }
    }
  }

  async function replayPendingOutboxIntoModels(): Promise<void> {
    const pending = await outbox.peekAll();
    if (pending.length === 0) {
      return;
    }
    const vaultParts: Uint8Array[] = [];
    const notePartsByDoc = new Map<string, Uint8Array[]>();

    for (const entry of pending) {
      if (entry.bytes.length === 0) {
        continue;
      }
      if (entry.docId === VAULT_DOC_ID) {
        vaultParts.push(entry.bytes);
      } else {
        const list = notePartsByDoc.get(entry.docId);
        if (list) {
          list.push(entry.bytes);
        } else {
          notePartsByDoc.set(entry.docId, [entry.bytes]);
        }
      }
    }

    if (vaultParts.length > 0) {
      vault.importBatch(vaultParts);
    }
    for (const [docId, slices] of notePartsByDoc.entries()) {
      fetchedDocs.add(docId);
      await noteStore.importBatch(docId, slices);
    }
  }

  async function reconcileView(emitNotices: boolean): Promise<ComputedView> {
    const nextView = computeView(
      vault,
      fetchedDocs,
      emitNotices ? currentView : undefined,
    );
    if (emitNotices) {
      for (const notice of nextView.notices) {
        noticesEmitter.emit({
          kind: notice.kind,
          docId: notice.docId,
          path: notice.diskPath,
          message: notice.message,
        });
      }
    }
    await diskBridge.applyView(nextView);
    currentView = nextView;
    return nextView;
  }

  async function resolveDocIdForPath(path: string): Promise<string | undefined> {
    const base = await ports.localStore.get<BaseRecord>('bases', path);
    if (base) {
      return base.docId;
    }
    const view = currentView ?? computeView(vault, fetchedDocs);
    return view.entries.get(path)?.docId;
  }

  bindVaultLocalUpdates();

  const core: SyncCore = {
    get deviceId(): string {
      return identity.deviceId;
    },
    get peerId(): string {
      return identity.mainPeer.toString();
    },
    get vaultId(): string {
      return currentVaultId;
    },
    get vault(): VaultModel {
      return vault;
    },
    get noteStore(): NoteStore {
      return noteStore;
    },
    get outbox(): Outbox {
      return outbox;
    },
    get diskBridge(): DiskBridge {
      return diskBridge;
    },
    get compactor(): Compactor {
      return compactor;
    },
    get contentFetcher(): ContentFetcher {
      return contentFetcher;
    },
    logBuffer,
    status$: statusObservable,
    notices$: noticesEmitter,
    remoteChanged$: remoteChangedEmitter,
    queue$: queueStore,

    async start(): Promise<void> {
      if (started) {
        return;
      }
      started = true;

      await logBuffer.load(ports.localStore);
      logBuffer.startFlush(ports.localStore);

      const savedVault = await ports.localStore.get<Uint8Array>('meta', VAULT_SNAPSHOT_META_KEY);
      if (savedVault && savedVault.length > 0) {
        vault.import(savedVault);
      } else if (currentVaultId.length > 0 && ports.platform.isOnline()) {
        // Fresh device or cleared IndexedDB: catch up vault doc from merged manifest + tail
        try {
          await catchUpVault({
            vaultId: currentVaultId,
            myDeviceId: identity.deviceId,
            vault,
            objectStore: ports.objectStore,
            localStore: ports.localStore,
            verifier,
            logger: ports.logger,
          });
        } catch (err) {
          ports.logger.warn('Initial catch-up failed; continuing with regular poll', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      await loadFetchedDocsFromBases();
      await replayPendingOutboxIntoModels();

      // Reconcile offline/external disk changes against stored bases (CUJ 4)
      await diskBridge.startupScan();
      if (currentDeviceName.length > 0 && currentDevicePlatform) {
        vault.setDeviceProfile(
          identity.mainPeer.toString(),
          currentDeviceName,
          currentDevicePlatform,
          ports.clock.now(),
        );
      }
      await persistVaultSnapshot();

      // Compute initial view (no transition notices on initial load)
      await reconcileView(false);

      if (currentVaultId.length > 0) {
        await uploader.start();
        poller.start();
        await poller.pollNow();
        if (keepFullCopy) {
          contentFetcher.setKeepFullCopy(true);
        }
      }
    },

    async stop(): Promise<void> {
      if (!started) {
        return;
      }
      started = false;
      poller.stop();
      uploader.stop();
      if (unsubVaultUpdates) {
        unsubVaultUpdates();
        unsubVaultUpdates = null;
      }
      await outbox.drain();
      await persistVaultSnapshot();
      await noteStore.close();
      logBuffer.stopFlush();
      await logBuffer.flush(ports.localStore);
    },

    async createVault(explicitVaultId?: string): Promise<CreateVaultResult> {
      const targetVaultId =
        explicitVaultId && explicitVaultId.length > 0
          ? explicitVaultId
          : currentVaultId.length > 0
            ? currentVaultId
            : generateVaultId(ports.random);

      const createdAt = ports.clock.now();
      const payload: VaultJson = {
        formatVersion: FORMAT_VERSION,
        vaultId: targetVaultId,
        createdAt,
      };
      const body = textEncoder.encode(JSON.stringify(payload, null, 2));
      const key = vaultJsonKey(targetVaultId);
      const putRes = await putCreateOnly(ports.objectStore, ports.localStore, key, body, {
        logger: ports.logger,
      });

      if (targetVaultId !== currentVaultId) {
        currentVaultId = targetVaultId;
        identity = loadOrCreate(ports.secureStore, currentVaultId, ports.random);
        await noteStore.close();
        vault = new VaultModel(identity.mainPeer);
        bindVaultLocalUpdates();
        noteStore = createNoteStore(identity.mainPeer);
        diskBridge = createDiskBridge(currentVaultId, identity.deviceId);
        uploader = createUploader(currentVaultId, identity);
        poller = createPoller(currentVaultId, identity.deviceId);
        compactor = createCompactor(currentVaultId, identity);
        contentFetcher = createContentFetcher(currentVaultId);
      }

      await diskBridge.startupScan();
      if (currentDeviceName.length > 0 && currentDevicePlatform) {
        vault.setDeviceProfile(
          identity.mainPeer.toString(),
          currentDeviceName,
          currentDevicePlatform,
          ports.clock.now(),
        );
      }
      await persistVaultSnapshot();
      await reconcileView(false);
      await uploader.flushNow();

      return {
        vaultId: currentVaultId,
        createdAt,
        alreadyExisted: putRes === 'exists',
      };
    },

    setDeviceProfile(name: string, platform: DevicePlatform): boolean {
      const trimmed = name.trim();
      if (trimmed.length === 0) {
        return false;
      }
      currentDeviceName = trimmed;
      currentDevicePlatform = platform;
      const changed = vault.setDeviceProfile(
        identity.mainPeer.toString(),
        trimmed,
        platform,
        ports.clock.now(),
      );
      if (changed) {
        void persistVaultSnapshot();
      }
      return changed;
    },

    async onAppBackground(): Promise<void> {
      contentFetcher.onAppBackground();
      poller.onAppBackground();
      await uploader.onAppBackground();
      await persistVaultSnapshot();
      await noteStore.flush();
      await logBuffer.flush(ports.localStore);
    },

    async onAppForeground(): Promise<void> {
      contentFetcher.onAppForeground();
      if (currentVaultId.length === 0) {
        return;
      }
      await poller.onAppForeground();
      if ((await outbox.count()) > 0) {
        await uploader.flushNow();
      }
      void compactor.maybeCompact().catch((err) => {
        ports.logger.warn('Foreground compaction check failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    },

    async flushNow(): Promise<UploadResult> {
      await outbox.drain();
      await persistVaultSnapshot();
      await noteStore.flush();
      return uploader.flushNow();
    },

    async pollNow(): Promise<PollResult> {
      return poller.pollNow();
    },

    async compactNow(): Promise<CompactionResult> {
      if (currentVaultId.length === 0) {
        return {
          compacted: false,
          reason: 'vault-not-configured',
          compactedDocIds: [],
          mirrorWrittenPaths: [],
        };
      }
      if (verifier.isReadOnly()) {
        return {
          compacted: false,
          reason: 'read-only',
          compactedDocIds: [],
          mirrorWrittenPaths: [],
        };
      }
      if (!ports.platform.isOnline()) {
        return {
          compacted: false,
          reason: 'offline',
          compactedDocIds: [],
          mirrorWrittenPaths: [],
        };
      }
      await outbox.drain();
      if ((await outbox.count()) > 0) {
        await persistVaultSnapshot();
        await noteStore.flush();
        const uploadRes = await uploader.flushNow();
        await outbox.drain();
        if (!uploadRes.uploaded && (await outbox.count()) > 0) {
          if (verifier.isReadOnly()) {
            return {
              compacted: false,
              reason: 'read-only',
              compactedDocIds: [],
              mirrorWrittenPaths: [],
            };
          }
          if (!ports.platform.isOnline()) {
            return {
              compacted: false,
              reason: 'offline',
              compactedDocIds: [],
              mirrorWrittenPaths: [],
            };
          }
          return {
            compacted: false,
            reason: 'upload-failed',
            compactedDocIds: [],
            mirrorWrittenPaths: [],
          };
        }
      }
      return compactor.compact({ force: true });
    },

    async onDiskChange(path: string): Promise<void> {
      await diskBridge.onDiskChange(path);
      await outbox.drain();
      await persistVaultSnapshot();
    },

    async onDiskBatch(events: DiskEvent[]): Promise<void> {
      await diskBridge.onDiskBatch(events);
      await outbox.drain();
      await persistVaultSnapshot();
    },

    getView(): ComputedView {
      return currentView ?? computeView(vault, fetchedDocs);
    },

    async fetch(path: string): Promise<void> {
      const docId = await resolveDocIdForPath(path);
      if (!docId) {
        return;
      }
      await contentFetcher.fetch(docId);
    },

    async freeUpSpace(paths: string[]): Promise<FreeUpSpaceResult> {
      const view = currentView ?? computeView(vault, fetchedDocs);
      const pathByDocId = new Map<string, string>();
      const docIds: string[] = [];

      for (const rawPath of paths) {
        const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (normalized.length === 0) continue;

        const exact = view.entries.get(normalized);
        if (exact) {
          if (!pathByDocId.has(exact.docId)) {
            pathByDocId.set(exact.docId, exact.diskPath);
            docIds.push(exact.docId);
          }
          continue;
        }

        // Folder prefix match
        const prefix = `${normalized}/`;
        for (const entry of view.entries.values()) {
          if (entry.diskPath.startsWith(prefix) && !pathByDocId.has(entry.docId)) {
            pathByDocId.set(entry.docId, entry.diskPath);
            docIds.push(entry.docId);
          }
        }
      }

      const res = await contentFetcher.freeUpSpace(docIds);
      return {
        freed: res.freed.map((id) => pathByDocId.get(id) ?? id),
        skipped: res.skipped.map((id) => pathByDocId.get(id) ?? id),
      };
    },

    setKeepFullCopy(enabled: boolean): void {
      keepFullCopy = enabled;
      contentFetcher.setKeepFullCopy(enabled);
    },

    async checkBucket(): Promise<BucketCheckResult> {
      const errors: string[] = [];
      let listStatus: 'pass' | 'fail' = 'pass';
      let getStatus: 'pass' | 'fail' | 'skipped' = 'skipped';
      let vaultJsonStatus: 'found' | 'missing' | 'invalid' | 'skipped' = 'skipped';

      const listPrefix = currentVaultId.length > 0 ? `${currentVaultId}/` : '';
      try {
        await ports.objectStore.list(listPrefix, { max: 1 });
      } catch (err) {
        listStatus = 'fail';
        const statusCode = err instanceof ObjectStoreError ? err.status : undefined;
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`list failed${statusCode !== undefined ? ` (HTTP ${statusCode})` : ''}: ${msg}`);
      }

      if (currentVaultId.length > 0) {
        try {
          const raw = await ports.objectStore.get(vaultJsonKey(currentVaultId));
          getStatus = 'pass';
          if (raw === null) {
            vaultJsonStatus = 'missing';
          } else {
            try {
              const parsed = JSON.parse(textDecoder.decode(raw)) as Partial<VaultJson>;
              if (
                typeof parsed === 'object' &&
                parsed !== null &&
                typeof parsed.vaultId === 'string' &&
                typeof parsed.formatVersion === 'number'
              ) {
                vaultJsonStatus = 'found';
              } else {
                vaultJsonStatus = 'invalid';
                errors.push('vault.json is missing required fields');
              }
            } catch {
              vaultJsonStatus = 'invalid';
              errors.push('vault.json is not valid JSON');
            }
          }
        } catch (err) {
          getStatus = 'fail';
          const statusCode = err instanceof ObjectStoreError ? err.status : undefined;
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`get vault.json failed${statusCode !== undefined ? ` (HTTP ${statusCode})` : ''}: ${msg}`);
        }
      }

      let metadata: BucketMetadata = {
        versioning: 'unknown',
        lifecycle: 'unknown',
        hiddenVersionDays: null,
      };
      try {
        metadata = await ports.objectStore.getBucketMetadata(
          currentVaultId.length > 0 ? `${currentVaultId}/` : undefined,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ports.logger.debug('getBucketMetadata failed during checkBucket', { error: msg });
      }

      const cachedCond = await ports.localStore.get<boolean>('meta', META_CONDITIONAL_PUT_KEY);
      const conditionalPut: 'supported' | 'fallback' | 'unknown' =
        cachedCond === true ? 'supported' : cachedCond === false ? 'fallback' : 'unknown';
      const warnings = computeBucketWarnings(metadata);

      return {
        ok: listStatus === 'pass' && getStatus !== 'fail' && vaultJsonStatus !== 'invalid',
        list: listStatus,
        get: getStatus,
        vaultJson: vaultJsonStatus,
        conditionalPut,
        metadata,
        warnings,
        errors,
      };
    },

    async exportDiagnostics(redact = true): Promise<string> {
      const currentStatus = statusObservable.get();
      const outboxCount = await outbox.count();
      return logBuffer.export(redact, {
        deviceId: identity.deviceId,
        vaultId: currentVaultId,
        pluginVersion,
        loroVersion,
        formatVersion: FORMAT_VERSION,
        keepFullCopy,
        outboxCount,
        lastConfirmedUploadAt: currentStatus.lastConfirmedUploadAt,
        lastPollAt: currentStatus.lastPollAt,
        lastError: currentStatus.lastError,
        readOnlyReason: currentStatus.readOnlyReason ?? null,
      });
    },

    async history(path: string): Promise<unknown[]> {
      if (!options.historyProvider) {
        return [];
      }
      const docId = await resolveDocIdForPath(path);
      if (!docId) {
        return [];
      }
      return options.historyProvider.getHistory(docId);
    },

    async revert(path: string, frontier: OpId[]): Promise<void> {
      if (!options.historyProvider) {
        return;
      }
      const docId = await resolveDocIdForPath(path);
      if (!docId) {
        return;
      }
      await options.historyProvider.revert(docId, frontier);
      await outbox.drain();
      await reconcileView(false);
    },
  };

  return core;
}
